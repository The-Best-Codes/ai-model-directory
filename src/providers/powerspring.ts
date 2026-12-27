import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  status: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.object({
    tools: z.boolean().nullish(),
    json_schema: z.boolean().nullish(),
    reasoning: z.boolean().nullish(),
    images: z.boolean().nullish(),
  }),
  pricing: z.object({
    currency: z.string(),
    input_per_million: priceSchema,
    output_per_million: priceSchema,
    cached_input_per_million: priceSchema,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function convertedPrice(value: string | null | undefined, rate: Decimal) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gte(0)
    ? price.mul(rate).toNumber()
    : undefined;
}

export const powerspringProvider: ProviderDefinition = {
  name: "powerspring",
  outputDirectory: "data/providers/powerspring/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.powerspring.eu/v1/models", {
      schema: responseSchema,
      label: "Powerspring API error",
    });

    const models = response.data.filter((model) => model.status !== "paused");

    progress?.tick(`api.powerspring.eu/v1/models (${models.length})`, true);

    return Promise.all(
      models.map(async (model) => {
        const rate = await fetchCurrencyExchangeRate(
          model.pricing.currency,
          "usd",
        );
        const capabilities = model.capabilities;

        return compactObject({
          id: model.id,
          name: model.name ?? model.id,
          open_weights: true,
          features: compactObject({
            attachment: capabilities.images ?? undefined,
            reasoning: capabilities.reasoning ?? undefined,
            tool_call: capabilities.tools ?? undefined,
            structured_output: capabilities.json_schema ?? undefined,
            temperature: true,
          }),
          pricing: compactObject({
            input: convertedPrice(model.pricing.input_per_million, rate),
            output: convertedPrice(model.pricing.output_per_million, rate),
            cache_read: convertedPrice(
              model.pricing.cached_input_per_million,
              rate,
            ),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(model.context_length),
            output: integerGreaterThanZero(model.max_output_tokens),
          }),
          modalities: {
            input: capabilities.images
              ? ["text" as const, "image" as const]
              : ["text" as const],
            output: ["text" as const],
          },
        });
      }),
    );
  },
};
