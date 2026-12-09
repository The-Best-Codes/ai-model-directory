import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  pricing: z.object({
    currency: z.string(),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    output: priceSchema,
    reasoning: priceSchema,
    cache_read: priceSchema,
    cache_write: priceSchema,
  }),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function convertedPrice(value: string | null | undefined, rate: Decimal) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gt(0)
    ? price.mul(rate).toNumber()
    : undefined;
}

export const lucidqueryProvider: ProviderDefinition = {
  name: "lucidquery",
  outputDirectory: "data/providers/lucidquery/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.lucidquery.com/v1/models", {
      schema: responseSchema,
      label: "LucidQuery API error",
    });

    progress?.tick(
      `api.lucidquery.com/v1/models (${response.data.length})`,
      true,
    );

    return Promise.all(
      response.data.map(async (model) => {
        const rate = await fetchCurrencyExchangeRate(
          model.pricing.currency,
          "usd",
        );

        return compactObject({
          id: model.id,
          name: model.id,
          release_date: timestampFromUnixSeconds(model.created),
          pricing: compactObject({
            input: convertedPrice(model.pricing.input, rate),
            output: convertedPrice(model.pricing.output, rate),
            reasoning: convertedPrice(model.pricing.reasoning, rate),
            cache_read: convertedPrice(model.pricing.cache_read, rate),
            cache_write: convertedPrice(model.pricing.cache_write, rate),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(model.max_input_tokens),
            output: integerGreaterThanZero(model.max_output_tokens),
          }),
          modalities: { input: ["text" as const], output: ["text" as const] },
        });
      }),
    );
  },
};
