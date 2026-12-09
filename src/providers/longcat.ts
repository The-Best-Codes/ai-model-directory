import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ProviderDefinition } from "./types.ts";

const amountSchema = z.object({
  primary: z.object({ currency: z.string(), amount: z.string() }),
});

const priceSetSchema = z.object({
  inputCacheMissPrice: amountSchema.nullish(),
  inputCacheHitPrice: amountSchema.nullish(),
  outputPrice: amountSchema.nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  paygo: z.object({
    origin: priceSetSchema,
    discount: priceSetSchema.nullish(),
  }),
});

const responseSchema = z.object({
  data: z.object({ models: z.array(apiModelSchema) }),
});

type Amount = z.infer<typeof amountSchema>;

export const longcatProvider: ProviderDefinition = {
  name: "longcat",
  outputDirectory: "data/providers/longcat/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://longcat.chat/api/pay/commercial/products/overview",
      { schema: responseSchema, label: "LongCat products API error" },
    );

    const models = response.data.models;

    progress?.tick(
      `longcat.chat/api/pay/commercial/products/overview (${models.length})`,
      true,
    );

    const rates = new Map<string, Decimal>();

    async function usd(amount: Amount | null | undefined) {
      if (!amount) {
        return undefined;
      }

      const { currency, amount: value } = amount.primary;
      const price = new Decimal(value);

      if (!price.isFinite() || price.isNegative()) {
        return undefined;
      }

      let rate = rates.get(currency);

      if (!rate) {
        rate = await fetchCurrencyExchangeRate(currency, "usd");
        rates.set(currency, rate);
      }

      return price.mul(rate).toNumber();
    }

    return Promise.all(
      models.map(async (model) => {
        const prices = model.paygo.discount ?? model.paygo.origin;

        return compactObject({
          id: model.id,
          name: model.displayName ?? model.id,
          pricing: compactObject({
            input: await usd(prices.inputCacheMissPrice),
            output: await usd(prices.outputPrice),
            cache_read: await usd(prices.inputCacheHitPrice),
          }),
        });
      }),
    );
  },
};
