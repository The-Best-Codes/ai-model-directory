import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.number().nonnegative().nullish();

const catalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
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
    long_context: z.unknown().optional(),
    tiers: z.unknown().optional(),
  }),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  models: z.array(catalogModelSchema),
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

    return response.models
      .filter(
        (model) =>
          model.category === "text" &&
          model.endpoint === "chat" &&
          model.pricing.unit === "per_1m_tokens",
      )
      .map((model) => {
        const capabilities = model.capabilities;
        const vision = capabilities?.includes("vision");
        const flatPricing =
          model.pricing.long_context === null && model.pricing.tiers === null;

        return compactObject({
          id: model.id,
          name: model.name,
          release_date: timestampFromDateInput(model.released_at),
          features: capabilities
            ? {
                attachment: vision,
                reasoning: capabilities.includes("thinking"),
                tool_call: capabilities.includes("function"),
              }
            : undefined,
          pricing: flatPricing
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
            input: ["text" as const, ...(vision ? (["image"] as const) : [])],
            output: ["text" as const],
          },
        });
      });
  },
};
