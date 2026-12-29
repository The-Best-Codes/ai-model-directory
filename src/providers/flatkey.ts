import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, normalizeModelId } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.number().nonnegative().nullish();

const catalogModelSchema = z.object({
  model: z.string(),
  type: z.string(),
  context_tokens: z.number().nullish(),
  per_million_tokens: z
    .object({
      input: priceSchema,
      output: priceSchema,
      cache_read: priceSchema,
      cache_write: priceSchema,
      audio_input: priceSchema,
    })
    .nullish(),
  peak_hours: z.object({ multiplier: z.number().positive() }).nullish(),
});

const responseSchema = z.object({
  data: z.object({
    currency: z.literal("USD"),
    items: z.array(catalogModelSchema),
  }),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

function tokenPricing({
  per_million_tokens: prices,
  peak_hours,
}: CatalogModel) {
  const peakPrice = (price: number | null | undefined) =>
    price === null || price === undefined
      ? undefined
      : new Decimal(price).mul(peak_hours?.multiplier ?? 1).toNumber();

  return compactObject({
    input: peakPrice(prices?.input),
    output: peakPrice(prices?.output),
    cache_read: peakPrice(prices?.cache_read),
    cache_write: peakPrice(prices?.cache_write),
    input_audio: peakPrice(prices?.audio_input),
  });
}

export const flatkeyProvider: ProviderDefinition = {
  name: "flatkey",
  outputDirectory: "data/providers/flatkey/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://flatkey.ai/api/models/price-index",
      {
        schema: responseSchema,
        label: "Flatkey price index error",
      },
    );

    const models = response.data.items
      .filter(
        (model) =>
          model.type === "text" &&
          typeof model.per_million_tokens?.input === "number" &&
          typeof model.per_million_tokens.output === "number",
      )
      .filter(
        (model, index, all) =>
          all.findIndex(
            (other) =>
              normalizeModelId(other.model) === normalizeModelId(model.model),
          ) === index,
      );

    progress?.tick(
      `flatkey.ai/api/models/price-index (${models.length})`,
      true,
    );

    return models.map((model) =>
      compactObject({
        id: model.model,
        name: model.model,
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_tokens),
        }),
        modalities: { output: ["text" as const] },
      }),
    );
  },
};
