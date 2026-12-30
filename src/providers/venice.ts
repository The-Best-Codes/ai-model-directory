import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.venice.ai/api/v1/models?type=all";

const tokenPricedTypes = new Set(["text", "decision", "embedding"]);

const apiPricingAmountSchema = z
  .object({
    usd: z.number().nullish(),
  })
  .partial();

const apiCapabilitiesSchema = z.object({
  supportsAudioInput: z.boolean().optional(),
  supportsFunctionCalling: z.boolean().optional(),
  supportsMultipleImages: z.boolean().optional(),
  supportsReasoning: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsResponseSchema: z.boolean().optional(),
  supportsVideoInput: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  created: z.number().nullish(),
  context_length: z.number().nullish().optional(),
  model_spec: z
    .object({
      name: z.string().optional(),
      availableContextTokens: z.number().nullish().optional(),
      maxCompletionTokens: z.number().nullish().optional(),
      maxInputTokens: z.number().nullish(),
      maxTotalTokens: z.number().nullish(),
      modelSource: z.string().nullish(),
      supportsStyleReferences: z.boolean().nullish(),
      supports_reference_audios: z.boolean().nullish(),
      voice_changer: z.boolean().nullish(),
      capabilities: apiCapabilitiesSchema.optional(),
      constraints: z
        .object({
          temperature: z.unknown().optional(),
          model_type: z.string().nullish(),
          audio_input: z.boolean().nullish(),
          topaz: z.object({ prompt: z.boolean().nullish() }).nullish(),
        })
        .partial()
        .optional(),
      pricing: z
        .object({
          input: apiPricingAmountSchema.optional(),
          output: apiPricingAmountSchema.optional(),
          cache_input: apiPricingAmountSchema.optional(),
          cache_write: apiPricingAmountSchema.optional(),
        })
        .partial()
        .optional(),
    })
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function getTextModelInput(
  capabilities: z.infer<typeof apiCapabilitiesSchema> | undefined,
): ModelModality[] {
  const modalities = new Set<ModelModality>(["text"]);

  if (capabilities?.supportsVision || capabilities?.supportsMultipleImages) {
    modalities.add("image");
  }

  if (capabilities?.supportsAudioInput) {
    modalities.add("audio");
  }

  if (capabilities?.supportsVideoInput) {
    modalities.add("video");
  }

  return ["text", "image", "audio", "video", "file"].filter(
    (entry): entry is ModelModality => modalities.has(entry as ModelModality),
  );
}

function getVideoInput(model: ApiModel): ModelModality[] | undefined {
  const constraints = model.model_spec?.constraints;
  const audio: ModelModality[] = constraints?.audio_input ? ["audio"] : [];

  switch (constraints?.model_type) {
    case "text-to-video":
      return ["text", ...audio];
    case "image-to-video":
      return ["text", "image", ...audio];
    case "video":
      return constraints.topaz && !constraints.topaz.prompt
        ? ["video", ...audio]
        : ["text", "video", ...audio];
    default:
      return undefined;
  }
}

function getModalities(model: ApiModel): ModelRecord["modalities"] {
  const spec = model.model_spec;

  switch (model.type) {
    case "text":
      return {
        input: getTextModelInput(spec?.capabilities),
        output: ["text"],
      };
    case "decision":
      return { input: ["text", "image"] };
    case "embedding":
      return { input: ["text"] };
    case "image":
      return {
        input: spec?.supportsStyleReferences ? ["text", "image"] : ["text"],
        output: ["image"],
      };
    case "inpaint":
      return { input: ["text", "image"], output: ["image"] };
    case "upscale":
      return { input: ["image"], output: ["image"] };
    case "video":
      return compactObject({
        input: getVideoInput(model),
        output: ["video" as const],
      });
    case "tts":
      return { input: ["text"], output: ["audio"] };
    case "asr":
      return { input: ["audio"], output: ["text"] };
    case "music":
      if (spec?.voice_changer) {
        return { input: ["audio"], output: ["audio"] };
      }

      return {
        input: spec?.supports_reference_audios ? ["text", "audio"] : ["text"],
        output: ["audio"],
      };
    default:
      return undefined;
  }
}

function getPricing(model: ApiModel): ModelRecord["pricing"] {
  const pricing = model.model_spec?.pricing;

  if (!tokenPricedTypes.has(model.type)) {
    return undefined;
  }

  return compactObject({
    input: nonNegativeNumber(pricing?.input?.usd),
    output:
      model.type === "embedding"
        ? undefined
        : nonNegativeNumber(pricing?.output?.usd),
    cache_read: nonNegativeNumber(pricing?.cache_input?.usd),
    cache_write: nonNegativeNumber(pricing?.cache_write?.usd),
  });
}

export const veniceProvider: ProviderDefinition = {
  name: "venice",
  outputDirectory: "data/providers/venice/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Venice API error",
    });

    progress?.tick(
      `api.venice.ai/api/v1/models?type=all (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const capabilities = model.model_spec?.capabilities;
      const modalities = getModalities(model);

      return compactObject({
        id: model.id,
        name: model.model_spec?.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.model_spec?.modelSource?.startsWith(
          "https://huggingface.co/",
        )
          ? true
          : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(modalities?.input),
          reasoning:
            capabilities?.supportsReasoning ??
            capabilities?.supportsReasoningEffort,
          tool_call: capabilities?.supportsFunctionCalling,
          structured_output: capabilities?.supportsResponseSchema,
          temperature:
            model.model_spec?.constraints?.temperature !== undefined
              ? true
              : undefined,
        }),
        pricing: getPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.model_spec?.availableContextTokens ?? model.context_length,
          ),
          input: integerGreaterThanZero(
            model.model_spec?.maxInputTokens ??
              model.model_spec?.maxTotalTokens,
          ),
          output: integerGreaterThanZero(model.model_spec?.maxCompletionTokens),
        }),
        modalities,
      });
    });
  },
};
