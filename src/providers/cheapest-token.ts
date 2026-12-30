import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  model_name: z.string(),
  display_name: z.string().nullish(),
  context_window: z.number().nullish(),
  input_per_1m_usd: priceSchema,
  output_per_1m_usd: priceSchema,
  our_per_1m_usd: priceSchema,
  cached_per_1m_usd: priceSchema,
  cache_write_per_1m_usd: priceSchema,
  category: z.string(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema).min(1) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const cheapestTokenProvider: ProviderDefinition = {
  name: "cheapest-token",
  outputDirectory: "data/providers/cheapest-token/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.cheapest-token.com/api/v1/models",
      { schema: responseSchema, label: "CheapestToken API error" },
    );

    progress?.tick(
      `api.cheapest-token.com/api/v1/models (${response.models.length})`,
      true,
    );

    return response.models.map((model) =>
      compactObject({
        id: model.model_name,
        name: model.display_name ?? model.model_name,
        features:
          model.category === "text-to-text"
            ? { tool_call: true, temperature: true }
            : undefined,
        pricing: compactObject({
          input: price(model.input_per_1m_usd),
          output: price(model.our_per_1m_usd ?? model.output_per_1m_usd),
          cache_read: price(model.cached_per_1m_usd),
          cache_write: price(model.cache_write_per_1m_usd),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
        }),
        modalities:
          model.category === "text-to-text"
            ? { input: ["text" as const], output: ["text" as const] }
            : undefined,
      }),
    );
  },
};
