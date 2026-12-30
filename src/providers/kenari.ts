import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://kenari.id/v1/models";

const separatelyListedModalities = [
  "embedding",
  "rerank",
  "moderation",
  "systemone",
];

const tokenBilledEndpoints = [
  "chat",
  "embeddings",
  "rerank",
  "moderations",
  "systemone",
];

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  endpoints: z.array(z.string()).optional(),
  context_length: z.number().nullish().optional(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  modalities: z
    .object({
      input: z.array(z.string()).optional(),
      output: z.array(z.string()).optional(),
    })
    .optional(),
  pricing: z
    .object({
      currency: z.string().optional(),
      unit: z.string().optional(),
      free: z.boolean().optional(),
      input: z.number().nullish().optional(),
      output: z.number().nullish().optional(),
      cache_read: z.number().nullish().optional(),
      cache_write: z.number().nullish().optional(),
    })
    .optional(),
  reasoning: z.boolean().optional(),
  tool_call: z.boolean().optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });
const defaultListSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function normalizeModalities(values: readonly string[] | undefined) {
  return filterModalities(
    values?.map((value) => (value.toLowerCase() === "pdf" ? "file" : value)),
  );
}

function priceFromMicroIdr(
  value: number | null | undefined,
  exchangeRate: Decimal,
): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const idrPerMillion = new Decimal(value).div(1_000_000);

  return convertCurrencyAmount(idrPerMillion.toNumber(), exchangeRate);
}

export const kenariProvider: ProviderDefinition = {
  name: "kenari",
  outputDirectory: "data/providers/kenari/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2 + separatelyListedModalities.length);

    const responsePromise = fetchJson(modelsUrl, {
      schema: defaultListSchema,
      label: "Kenari API error",
    });
    const exchangeRatePromise = fetchCurrencyExchangeRate("idr", "usd");

    const response = await responsePromise;

    progress?.tick(`kenari.id/v1/models (${response.data.length})`, true);

    const models = [...response.data];

    for (const modality of separatelyListedModalities) {
      const { data } = await fetchJson(`${modelsUrl}?modality=${modality}`, {
        schema: responseSchema,
        label: `Kenari ${modality} models API error`,
      });

      models.push(...data);
      progress?.tick(
        `kenari.id/v1/models?modality=${modality} (${data.length})`,
        true,
      );
    }

    const exchangeRate = await exchangeRatePromise;

    progress?.tick(`idr->usd exchange rate (${exchangeRate.toString()})`, true);

    return models.map((model) => {
      const input = normalizeModalities(model.modalities?.input);
      const output = model.endpoints?.includes("embeddings")
        ? undefined
        : normalizeModalities(model.modalities?.output);
      const pricing = model.pricing;
      const tokenBilled = hasAnyString(
        model.endpoints,
        ...tokenBilledEndpoints,
      );
      const free = pricing?.free === true;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.reasoning ?? undefined,
          tool_call: model.tool_call ?? undefined,
        }),
        pricing:
          pricing && tokenBilled
            ? compactObject({
                input: free
                  ? 0
                  : priceFromMicroIdr(pricing.input, exchangeRate),
                output: free
                  ? 0
                  : priceFromMicroIdr(pricing.output, exchangeRate),
                cache_read: free
                  ? 0
                  : priceFromMicroIdr(pricing.cache_read, exchangeRate),
                cache_write: free
                  ? 0
                  : priceFromMicroIdr(pricing.cache_write, exchangeRate),
              })
            : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
