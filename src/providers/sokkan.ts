import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  available: z.boolean(),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("1M tokens"),
    prompt: priceSchema,
    cached: priceSchema,
    completion: priceSchema,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const sokkanProvider: ProviderDefinition = {
  name: "sokkan",
  outputDirectory: "data/providers/sokkan/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://router.sokkan.ch/v1/models", {
      schema: responseSchema,
      label: "SOKKAN Router API error",
    });

    const models = response.data.filter((model) => model.available);

    progress?.tick(`router.sokkan.ch/v1/models (${models.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: true,
        pricing: compactObject({
          input: price(model.pricing.prompt),
          output: price(model.pricing.completion),
          cache_read: price(model.pricing.cached),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
      }),
    );
  },
};
