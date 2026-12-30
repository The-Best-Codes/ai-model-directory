import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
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

const modelTags = [
  "Instruct",
  "Embedding",
  "Rerank",
  "Decision",
  "Image-Gen",
  "Image-Edit",
  "Transcription",
  "Speech",
  "OCR",
];

const placeholderOutputShare = new Decimal("0.9");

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
  context_size: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  tags: z.array(z.string()).nullish(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function outputLimit(model: ApiModel): number | undefined {
  const context = integerGreaterThanZero(model.context_size);
  const output = integerGreaterThanZero(model.max_output_tokens);

  return context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output)
    ? undefined
    : output;
}

function pricingCurrency(model: ApiModel): string {
  return model.pricing?.currency?.trim().toLowerCase() || "usd";
}

export const cortecsProvider: ProviderDefinition = {
  name: "cortecs",
  outputDirectory: "data/providers/cortecs/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", modelTags.length);

    const modelsById = new Map<string, ApiModel>();

    for (const tag of modelTags) {
      const response = await fetchJson(
        `https://api.cortecs.ai/v1/models?tag=${tag}&currency=USD`,
        {
          schema: responseSchema,
          label: `Cortecs API error (${tag})`,
        },
      );

      for (const model of response.data) {
        modelsById.set(model.id, model);
      }

      progress?.tick(
        `api.cortecs.ai/v1/models?tag=${tag} (${response.data.length})`,
        true,
      );
    }

    const models = [...modelsById.values()];

    const currencies = [...new Set(models.map(pricingCurrency))];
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

    return models.map((model) => {
      const exchangeRate = exchangeRates.get(pricingCurrency(model))!;
      const chat = hasAnyString(model.tags, "instruct");
      const price = (value: number | null | undefined) =>
        value === 0 && !chat
          ? undefined
          : convertCurrencyAmount(nonNegativeNumber(value), exchangeRate);
      const input = filterModalities(model.input_modalities);
      const output = filterModalities(model.output_modalities);
      const features =
        chat && model.supported_features?.length
          ? model.supported_features
          : undefined;

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: chat ? hasAnyString(model.tags, "reasoning") : undefined,
          tool_call:
            features !== undefined
              ? hasAnyString(features, "tools")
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
          output: chat ? outputLimit(model) : undefined,
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
