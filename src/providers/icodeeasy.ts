import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1) })).min(1),
});

const priceSchema = z.number().nonnegative().nullish();

const pricingSchema = z.object({
  pricing: z
    .array(
      z.object({
        model_id: z.string().nullish(),
        model_display: z.string().nullish(),
        input_rmb: priceSchema,
        output_rmb: priceSchema,
        cache_read_rmb: priceSchema,
        cache_write_rmb: priceSchema,
        image_rmb: priceSchema,
      }),
    )
    .min(1),
});

export const icodeeasyProvider: ProviderDefinition = {
  name: "icodeeasy",
  outputDirectory: "data/providers/icodeeasy/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const catalog = await fetchJson("https://api.icodeeasy.ai/v1/models", {
      schema: catalogSchema,
      label: "I Code Easy model list error",
    });
    const available = new Set(catalog.data.map((model) => model.id));
    progress?.tick(`api.icodeeasy.ai/v1/models (${available.size})`, true);

    const { pricing } = await fetchJson(
      "https://icodeeasy.ai/api/public/model-pricing",
      { schema: pricingSchema, label: "I Code Easy pricing error" },
    );
    progress?.tick(
      `icodeeasy.ai/api/public/model-pricing (${pricing.length})`,
      true,
    );

    const cnyToUsd = await fetchCurrencyExchangeRate("cny", "usd");
    progress?.tick(`cny->usd (${cnyToUsd.toString()})`, true);

    const toUsd = (price: number | null | undefined) =>
      convertCurrencyAmount(price ?? undefined, cnyToUsd);

    const models: ModelRecord[] = [];
    for (const row of pricing) {
      const id = row.model_id;
      if (
        !id ||
        !available.has(id) ||
        row.image_rmb != null ||
        row.input_rmb == null ||
        row.output_rmb == null
      ) {
        continue;
      }

      models.push({
        id,
        name: row.model_display?.trim() || id,
        modalities: { input: ["text"], output: ["text"] },
        pricing: compactObject({
          input: toUsd(row.input_rmb),
          output: toUsd(row.output_rmb),
          cache_read: toUsd(row.cache_read_rmb),
          cache_write: toUsd(row.cache_write_rmb),
        }),
      });
    }

    if (!models.length) {
      throw new Error("I Code Easy returned no matching token-priced models");
    }

    return models;
  },
};
