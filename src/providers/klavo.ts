import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.number().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  credit_pricing: z.object({
    input: priceSchema,
    cached_input: priceSchema,
    output: priceSchema,
  }),
  meta: z
    .object({
      max_output: z.number().nullish(),
      reasoning: z.boolean().nullish(),
      tools: z.boolean().nullish(),
    })
    .nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function rubToUsd(value: number | null | undefined, rate: Decimal) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).mul(rate).toNumber();
}

function outputLimit(model: z.infer<typeof apiModelSchema>) {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.meta?.max_output);

  return context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul(0.9).floor().lte(output)
    ? undefined
    : output;
}

export const klavoProvider: ProviderDefinition = {
  name: "klavo",
  outputDirectory: "data/providers/klavo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.klavo.ru/v1/models", {
      schema: responseSchema,
      label: "Klavo API error",
    });
    const rubToUsdRate = await fetchCurrencyExchangeRate("rub", "usd");

    progress?.tick(`api.klavo.ru/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = model.type === "chat";
      const pricing = model.credit_pricing;
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: chat
          ? compactObject({
              attachment: hasAttachmentSource(inputModalities),
              reasoning: model.meta?.reasoning ?? undefined,
              tool_call: model.meta?.tools ?? undefined,
            })
          : undefined,
        pricing: compactObject({
          input: rubToUsd(pricing.input, rubToUsdRate),
          output: chat ? rubToUsd(pricing.output, rubToUsdRate) : undefined,
          cache_read: chat
            ? rubToUsd(pricing.cached_input, rubToUsdRate)
            : undefined,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
