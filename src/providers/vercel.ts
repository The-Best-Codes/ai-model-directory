import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  released: z.number().optional(),
  context_window: z.number().nullish(),
  max_tokens: z.number().nullish(),
  type: z.string().optional(),
  tags: z.array(z.string()).optional(),
  knowledge: z.string().nullish(),
  temperature: z.boolean().nullish(),
  reasoning_options: z.array(z.unknown()).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  modalities: z
    .object({
      input: z.array(z.string()).nullish(),
      output: z.array(z.string()).nullish(),
    })
    .nullish(),
  video_capabilities: z
    .object({ input_limits: z.record(z.string(), z.unknown()).nullish() })
    .nullish(),
  pricing: z
    .object({
      input: z.string().nullish(),
      output: z.string().nullish(),
      input_cache_read: z.string().nullish(),
      input_cache_write: z.string().nullish(),
      audio_input_token_cost: z.string().nullish(),
      audio_output_token_cost: z.string().nullish(),
      speech_input_character_cost: z.string().nullish(),
      speech_output_cost_per_second: z.string().nullish(),
      transcription_duration_cost_per_second: z.string().nullish(),
    })
    .nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function normalizeModalitySources(
  values: readonly string[] | null | undefined,
): string[] | undefined {
  return values?.map((value) => (value === "pdf" ? "file" : value));
}

function getInputModalities(
  tags: readonly string[] | undefined,
): string[] | undefined {
  if (!tags) {
    return undefined;
  }

  const result: string[] = ["text"];

  if (hasAnyString(tags, "vision")) {
    result.push("image");
  }

  if (hasAnyString(tags, "file-input")) {
    result.push("file");
  }

  if (hasAnyString(tags, "audio-input")) {
    result.push("audio");
  }

  if (hasAnyString(tags, "video-input")) {
    result.push("video");
  }

  return result;
}

function getDeclaredInputModalities(model: ApiModel): string[] | undefined {
  const declared = normalizeModalitySources(model.modalities?.input);
  const videoInputs = Object.keys(model.video_capabilities?.input_limits ?? {});

  return declared ? [...declared, ...videoInputs] : undefined;
}

function getCapability(
  model: ApiModel,
  ...names: string[]
): boolean | undefined {
  if (
    hasAnyString(model.tags, ...names) ||
    hasAnyString(model.supported_parameters, ...names)
  ) {
    return true;
  }

  return model.type === "language" &&
    (model.tags?.length || model.supported_parameters?.length)
    ? false
    : undefined;
}

function isBilledByCharacterOrDuration(pricing: ApiModel["pricing"]): boolean {
  return [
    pricing?.speech_input_character_cost,
    pricing?.speech_output_cost_per_second,
    pricing?.transcription_duration_cost_per_second,
  ].some((cost) => cost !== null && cost !== undefined);
}

function getOutputLimit(model: ApiModel): number | undefined {
  return model.type !== "language" && model.max_tokens === model.context_window
    ? undefined
    : integerGreaterThanZero(model.max_tokens);
}

export const vercelProvider: ProviderDefinition = {
  name: "vercel",
  outputDirectory: "data/providers/vercel/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://ai-gateway.vercel.sh/v1/models", {
      schema: responseSchema,
      label: "Vercel AI Gateway API error",
    });

    progress?.tick(
      `ai-gateway.vercel.sh/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input =
        filterModalities(getDeclaredInputModalities(model)) ??
        filterModalities(getInputModalities(model.tags));
      const output: ModelModality[] | undefined =
        filterModalities(model.modalities?.output) ??
        (model.type === "language"
          ? ["text"]
          : model.type === "image"
            ? ["image"]
            : model.type === "video"
              ? ["video"]
              : undefined);
      const hasAttachment = input
        ? input.some((modality) => modality !== "text")
        : undefined;
      const tokenPricing = isBilledByCharacterOrDuration(model.pricing)
        ? undefined
        : model.pricing;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.tags
          ? hasAnyString(model.tags, "open-weights") || undefined
          : undefined,
        knowledge_cutoff: timestampFromDateInput(model.knowledge),
        release_date: timestampFromUnixSeconds(model.released),
        features: compactObject({
          attachment: hasAttachment,
          reasoning:
            (model.reasoning_options?.length ?? 0) > 0 ||
            getCapability(model, "reasoning"),
          tool_call: getCapability(model, "tool-use", "tools"),
          structured_output: getCapability(
            model,
            "structured-output",
            "structured_outputs",
          ),
          temperature: model.temperature ?? undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(tokenPricing?.input),
          output: pricePerMillion(tokenPricing?.output),
          cache_read: pricePerMillion(tokenPricing?.input_cache_read),
          cache_write: pricePerMillion(tokenPricing?.input_cache_write),
          input_audio: pricePerMillion(tokenPricing?.audio_input_token_cost),
          output_audio: pricePerMillion(tokenPricing?.audio_output_token_cost),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
          output: getOutputLimit(model),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
