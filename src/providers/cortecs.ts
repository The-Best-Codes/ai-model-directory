import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  pricing: z
    .object({
      currency: z.string().optional(),
      input_token: z.number().optional(),
      output_token: z.number().optional(),
      cache_read_cost: z.number().nullish(),
      cache_write_cost: z.number().nullish(),
    })
    .optional(),
  context_size: z.number().optional(),
  max_output_tokens: z.number().nullish(),
  tags: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function pricingCurrency(model: z.infer<typeof apiModelSchema>): string {
  return model.pricing?.currency?.trim().toLowerCase() || "usd";
}

export const cortecsProvider: ProviderDefinition = {
  name: "cortecs",
  outputDirectory: "data/providers/cortecs/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.cortecs.ai/v1/models", {
      schema: responseSchema,
      headers: withBearerToken(process.env.CORTECS_API_KEY),
      label: "Cortecs API error",
    });

    progress?.tick(`api.cortecs.ai/v1/models (${response.data.length})`, true);

    const currencies = [...new Set(response.data.map(pricingCurrency))];
    progress?.beginPhase("exchange-rates", currencies.length);
    const exchangeRates = new Map(
      await Promise.all(
        currencies.map(async (currency) => {
          const rate = await fetchCurrencyExchangeRate(currency, "usd");
          progress?.tick(`${currency}->usd (${rate.toString()})`, true);
          return [currency, rate] as const;
        }),
      ),
    );

    return response.data.map((model) => {
      const exchangeRate = exchangeRates.get(pricingCurrency(model))!;
      const price = (value: number | null | undefined) =>
        convertCurrencyAmount(nonNegativeNumber(value), exchangeRate);
      const input = filterModalities(model.input_modalities);
      const output = filterModalities(model.output_modalities);
      const features = model.supported_features;

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment:
            hasAttachmentSupport(input) ??
            (model.tags !== undefined
              ? hasAnyString(model.tags, "vision", "document", "audio")
              : undefined),
          reasoning:
            model.tags !== undefined
              ? hasAnyString(model.tags, "reasoning")
              : undefined,
          tool_call:
            model.tags !== undefined
              ? hasAnyString(model.tags, "tools")
              : undefined,
          structured_output:
            features !== undefined
              ? hasAnyString(features, "json_mode")
              : undefined,
        }),
        pricing: compactObject({
          input: price(model.pricing?.input_token),
          output: price(model.pricing?.output_token),
          cache_read: price(model.pricing?.cache_read_cost),
          cache_write: price(model.pricing?.cache_write_cost),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_size),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
