import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  type: z.string().optional(),
  endpoints: z.array(z.string()).optional(),
  hugging_face_id: z.string().optional(),
  context_window: z.number().optional(),
  multimodal: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  tool_calling: z.boolean().optional(),
  pricing: z
    .object({
      inputTokenPricePer1M: z.number().optional(),
      outputTokenPricePer1M: z.number().optional(),
      cachedInputTokenPricePer1M: z.number().optional(),
      requestPrice: z.number().optional(),
    })
    .optional(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const serviceTypes = new Set(["tool", "document"]);

function isBilledOnlyPerRequest(pricing: ApiModel["pricing"]): boolean {
  return Boolean(
    pricing?.requestPrice &&
    !pricing.inputTokenPricePer1M &&
    !pricing.outputTokenPricePer1M,
  );
}

function modalitiesForType(
  type: string | undefined,
  multimodal: boolean | undefined,
  hasChatEndpoint: boolean,
): { input?: ModelModality[]; output?: ModelModality[] } {
  switch (type) {
    case "chat":
      return {
        input: multimodal ? ["text", "image"] : ["text"],
        output: ["text"],
      };
    case "safety":
      return { input: ["text"], output: ["text"] };
    case "embedding":
    case "decision":
      return { input: ["text"] };
    case "audio":
      return {
        input: hasChatEndpoint ? ["text", "audio"] : ["audio"],
        output: ["text"],
      };
    case "tts":
      return { input: ["text"], output: ["audio"] };
    default:
      return {};
  }
}

export const tinfoilProvider: ProviderDefinition = {
  name: "tinfoil",
  outputDirectory: "data/providers/tinfoil/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://inference.tinfoil.sh/v1/models", {
      schema: responseSchema,
      label: "Tinfoil API error",
    });

    const models = response.data.filter(
      (model) => !serviceTypes.has(model.type ?? ""),
    );

    progress?.tick(`inference.tinfoil.sh/v1/models (${models.length})`, true);

    return models.map((model) => {
      const isChat = model.type === "chat";
      const hasChatEndpoint =
        model.endpoints?.includes("/v1/chat/completions") ?? isChat;
      const modalities = modalitiesForType(
        model.type,
        model.multimodal,
        hasChatEndpoint,
      );
      const generatesStructuredText =
        hasChatEndpoint && (isChat || model.type === "safety");

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: modalities.input
            ? modalities.input.some((entry) => entry !== "text")
            : undefined,
          reasoning: hasChatEndpoint ? model.reasoning : undefined,
          tool_call: hasChatEndpoint ? model.tool_calling : undefined,
          structured_output: generatesStructuredText ? true : undefined,
        }),
        pricing: isBilledOnlyPerRequest(model.pricing)
          ? undefined
          : compactObject({
              input: nonNegativeNumber(model.pricing?.inputTokenPricePer1M),
              output: hasChatEndpoint
                ? nonNegativeNumber(model.pricing?.outputTokenPricePer1M)
                : undefined,
              cache_read: nonNegativeNumber(
                model.pricing?.cachedInputTokenPricePer1M,
              ),
            }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
        }),
        modalities: compactObject(modalities),
      });
    });
  },
};
