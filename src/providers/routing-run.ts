import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  pricePerMillion,
} from "../lib/model.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  attachment: z.boolean(),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
  }),
  modalities: z.object({
    input: z.array(z.string()),
    output: z.array(z.string()),
  }),
  reasoning: z.boolean(),
  limit: z.object({
    context: z.number().nullable(),
    output: z.number().nullable(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const pricingResponseSchema = z.object({
  models: z
    .array(
      z.object({
        model: z.string(),
        cache_read_per_million: z.number().nullish(),
        cache_write_per_million: z.number().nullish(),
      }),
    )
    .min(1),
});

export const routingRunProvider: ProviderDefinition = {
  name: "routing-run",
  outputDirectory: "data/providers/routing-run/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.routing.run/v1/models", {
      schema: responseSchema,
      label: "routing.run API error",
    });

    progress?.tick(`api.routing.run/v1/models (${response.data.length})`, true);

    const pricingResponse = await fetchJson(
      "https://api.routing.run/v1/pricing",
      {
        schema: pricingResponseSchema,
        label: "routing.run pricing API error",
      },
    );

    progress?.tick(
      `api.routing.run/v1/pricing (${pricingResponse.models.length})`,
      true,
    );

    const cachePrices = new Map(
      pricingResponse.models.map((price) => [price.model, price]),
    );

    return response.data.map((model) => {
      const cachePrice = cachePrices.get(model.id);
      const input = filterModalities(model.modalities.input);
      const output = filterModalities(model.modalities.output);

      return compactObject({
        id: model.id,
        name: model.name,
        features: compactObject({
          attachment: model.attachment || undefined,
          reasoning: model.reasoning || undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: nonNegativeNumber(cachePrice?.cache_read_per_million),
          cache_write: nonNegativeNumber(cachePrice?.cache_write_per_million),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.limit.context),
          output: integerGreaterThanZero(model.limit.output),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
