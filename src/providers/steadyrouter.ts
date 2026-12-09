import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const groupPriceSchema = z.object({
  quota_type: z.number(),
  group_ratio: z.number(),
  input: z.number().optional(),
  output: z.number().optional(),
  cache_read: z.number().optional(),
  cache_write_5m: z.number().optional(),
});

const apiModelSchema = z.object({
  model_name: z.string(),
  group_prices: z.record(z.string(), groupPriceSchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const statusSchema = z.object({ data: z.object({ price: z.number() }) });

type GroupPrice = z.infer<typeof groupPriceSchema>;

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function cheapestTokenGroup(groupPrices: Record<string, GroupPrice>) {
  return Object.values(groupPrices)
    .filter((group) => group.quota_type === 0 && group.input !== undefined)
    .sort((left, right) => left.group_ratio - right.group_ratio)[0];
}

function usdPrice(value: number | undefined, usdPerQuota: Decimal) {
  return value === undefined || value < 0
    ? undefined
    : new Decimal(value).mul(usdPerQuota).toNumber();
}

export const steadyrouterProvider: ProviderDefinition = {
  name: "steadyrouter",
  outputDirectory: "data/providers/steadyrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(
      "https://www.steadyrouter.com/api/pricing",
      { schema: responseSchema, label: "SteadyRouter pricing API error" },
    );

    progress?.tick(
      `www.steadyrouter.com/api/pricing (${response.data.length})`,
      true,
    );

    const status = await fetchJson("https://www.steadyrouter.com/api/status", {
      schema: statusSchema,
      label: "SteadyRouter status API error",
    });
    const cnyToUsd = await fetchCurrencyExchangeRate("cny", "usd");
    const usdPerQuota = new Decimal(status.data.price).mul(cnyToUsd);

    progress?.tick(
      `top-up rate (¥${status.data.price} per quota dollar)`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.model_name));
      const group = cheapestTokenGroup(model.group_prices);

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: group
          ? compactObject({
              input: usdPrice(group.input, usdPerQuota),
              output: usdPrice(group.output, usdPerQuota),
              cache_read: usdPrice(group.cache_read, usdPerQuota),
              cache_write: usdPrice(group.cache_write_5m, usdPerQuota),
            })
          : undefined,
        limit: matched?.limit,
        modalities: matched?.modalities,
      });
    });
  },
};
