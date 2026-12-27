import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const outputByEndpoint = new Map<string, ModelModality>([
  ["chat", "text"],
  ["image", "image"],
  ["image_edit", "image"],
  ["video", "video"],
  ["audio_music", "audio"],
]);

const imageInputCapabilities = [
  "vision",
  "image-to-image",
  "image-to-video",
  "reference-image",
];

const priceSchema = z.number().nonnegative().nullish();

const catalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  vendor: z.string(),
  endpoint: z.string(),
  capabilities: z.array(z.string()).nullish(),
  released_at: z.string().nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: z.object({
    unit: z.string(),
    input: priceSchema,
    output: priceSchema,
    cache_read: priceSchema,
    cache_write: priceSchema,
  }),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  models: z.array(catalogModelSchema).min(1),
});

export const kunavoProvider: ProviderDefinition = {
  name: "kunavo",
  outputDirectory: "data/providers/kunavo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://kunavo.com/pricing.json", {
      schema: responseSchema,
      label: "Kunavo public catalog error",
    });

    progress?.tick(`kunavo.com/pricing.json (${response.models.length})`, true);

    return response.models.flatMap((model) => {
      const output = outputByEndpoint.get(model.endpoint);

      if (!output) {
        return [];
      }

      const capabilities = model.capabilities?.length
        ? model.capabilities
        : undefined;
      const imageInput = capabilities?.some((capability) =>
        imageInputCapabilities.includes(capability),
      );
      const isChat = model.endpoint === "chat";

      return [
        compactObject({
          id: model.id,
          name: model.name,
          release_date: timestampFromDateInput(model.released_at),
          features: capabilities
            ? compactObject({
                attachment: imageInput,
                reasoning: isChat
                  ? capabilities.includes("thinking")
                  : undefined,
                tool_call: isChat
                  ? capabilities.includes("function")
                  : undefined,
                structured_output:
                  isChat && model.vendor === "Anthropic" ? true : undefined,
              })
            : undefined,
          pricing:
            model.pricing.unit === "per_1m_tokens"
              ? compactObject({
                  input: model.pricing.input ?? undefined,
                  output: model.pricing.output ?? undefined,
                  cache_read: model.pricing.cache_read ?? undefined,
                  cache_write: model.pricing.cache_write ?? undefined,
                })
              : undefined,
          limit: compactObject({
            context: integerGreaterThanZero(model.context_window),
            output: integerGreaterThanZero(model.max_output_tokens),
          }),
          modalities: {
            input: [
              "text" as const,
              ...(imageInput ? (["image"] as const) : []),
            ],
            output: [output],
          },
        }),
      ];
    });
  },
};
