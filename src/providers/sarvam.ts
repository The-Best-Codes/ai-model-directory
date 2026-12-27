import type Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingSchema = z.object({
  currency: z.literal("INR"),
  unit: z.literal("per_1m_tokens"),
  input: z.number().nullish(),
  cached_input: z.number().nullish(),
  output: z.number().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  created: z.number().nullish(),
  display_name: z.string().nullish(),
  model_card_url: z.string().nullish(),
  modalities: z.object({
    input: z.array(z.string()),
    output: z.array(z.string()),
  }),
  supports_tools: z.boolean().nullish(),
  context_length: z.number().nullish(),
  reasoning: z.object({}).passthrough().nullish(),
  default_parameters: z.object({ temperature: z.number().nullish() }).nullish(),
  pricing: pricingSchema.nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiPricing = z.infer<typeof pricingSchema>;

function pricingInUsd(
  pricing: ApiPricing | null | undefined,
  exchangeRate: Decimal,
) {
  if (!pricing) {
    return undefined;
  }

  return compactObject({
    input: convertCurrencyAmount(pricing.input ?? undefined, exchangeRate),
    output: convertCurrencyAmount(pricing.output ?? undefined, exchangeRate),
    cache_read: convertCurrencyAmount(
      pricing.cached_input ?? undefined,
      exchangeRate,
    ),
  });
}

export const sarvamProvider: ProviderDefinition = {
  name: "sarvam",
  outputDirectory: "data/providers/sarvam/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.sarvam.ai/v2/models", {
      schema: responseSchema,
      label: "Sarvam AI API error",
    });

    progress?.tick(`api.sarvam.ai/v2/models (${response.data.length})`, true);

    const exchangeRate = await fetchCurrencyExchangeRate("inr", "usd");

    progress?.tick(`inr->usd exchange rate (${exchangeRate.toString()})`, true);

    return response.data.map((model) => {
      const chat = model.type === "chat";
      const input = filterModalities(model.modalities.input);

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.model_card_url?.startsWith(
          "https://huggingface.co/",
        )
          ? true
          : undefined,
        features: chat
          ? compactObject({
              attachment: hasAttachmentSupport(input),
              reasoning: model.reasoning ? true : undefined,
              tool_call: model.supports_tools ?? undefined,
              structured_output: true,
              temperature:
                typeof model.default_parameters?.temperature === "number"
                  ? true
                  : undefined,
            })
          : undefined,
        pricing: pricingInUsd(model.pricing, exchangeRate),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.modalities.output),
        }),
      });
    });
  },
};
