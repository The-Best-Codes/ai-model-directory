import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogUrl =
  "https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products";

const pageSize = 100;

const availableStatuses = new Set(["general_availability", "preview"]);

const tokensPerMillion = new Decimal(1_000_000);

const nanosPerUnit = new Decimal(1_000_000_000);

const pricingFields = {
  input_token: "input",
  output_token: "output",
  input_cached_token: "cache_read",
} as const;

type PricingField = (typeof pricingFields)[keyof typeof pricingFields];

const productSchema = z.object({
  product: z.string(),
  status: z.string(),
  price: z
    .object({
      retail_price: z.object({
        currency_code: z.string(),
        units: z.number(),
        nanos: z.number(),
      }),
    })
    .nullish(),
  unit_of_measure: z.object({ unit: z.string(), size: z.number() }).nullish(),
  properties: z.object({
    generative_apis: z.object({
      reasoning: z.boolean().nullish(),
      consumption_mode: z.string(),
      tasks: z.array(z.string()).nullish(),
      token_type: z.string().nullish(),
    }),
  }),
});

const responseSchema = z.object({
  products: z.array(productSchema),
  total_count: z.number(),
});

type Product = z.infer<typeof productSchema>;

function isPricingTokenType(
  value: string | null | undefined,
): value is keyof typeof pricingFields {
  return value !== null && value !== undefined && value in pricingFields;
}

async function fetchProducts() {
  const products: Product[] = [];

  for (let page = 1; ; page += 1) {
    const response = await fetchJson(
      `${catalogUrl}?product_types=generative_apis&page_size=${pageSize}&page=${page}`,
      { schema: responseSchema, label: "Scaleway product catalog API error" },
    );

    products.push(...response.products);

    if (
      response.products.length === 0 ||
      products.length >= response.total_count
    ) {
      return products;
    }
  }
}

function pricePerMillion(product: Product, rate: Decimal) {
  const unit = product.unit_of_measure;
  const retail = product.price?.retail_price;

  if (!retail || !unit || unit.unit !== "token" || unit.size <= 0) {
    return undefined;
  }

  return new Decimal(retail.units)
    .plus(new Decimal(retail.nanos).div(nanosPerUnit))
    .mul(tokensPerMillion)
    .div(unit.size)
    .mul(rate)
    .toNumber();
}

function modalities(tasks: string[]) {
  if (tasks.includes("chat")) {
    const input: ModelModality[] = tasks.includes("vision")
      ? ["text", "image"]
      : ["text"];

    return { input, output: ["text" as const] };
  }

  if (tasks.includes("audio_transcription")) {
    return { input: ["audio" as const], output: ["text" as const] };
  }

  if (tasks.includes("ocr")) {
    return {
      input: ["image" as const, "file" as const],
      output: ["text" as const],
    };
  }

  return undefined;
}

export const scalewayProvider: ProviderDefinition = {
  name: "scaleway",
  outputDirectory: "data/providers/scaleway/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const products = (await fetchProducts()).filter(
      (product) =>
        product.properties.generative_apis.consumption_mode === "realtime" &&
        availableStatuses.has(product.status),
    );

    const byModel = Map.groupBy(products, (product) => product.product);

    progress?.tick(`api.scaleway.com/product-catalog (${byModel.size})`, true);

    const rates = new Map<string, Decimal>();

    for (const product of products) {
      const currency = product.price?.retail_price.currency_code;

      if (currency && !rates.has(currency)) {
        rates.set(currency, await fetchCurrencyExchangeRate(currency, "usd"));
      }
    }

    return [...byModel].map(([id, entries]) => {
      const tasks = [
        ...new Set(
          entries.flatMap(
            (entry) => entry.properties.generative_apis.tasks ?? [],
          ),
        ),
      ];
      const pricing: Partial<Record<PricingField, number>> = {};

      for (const entry of entries) {
        const tokenType = entry.properties.generative_apis.token_type;
        const currency = entry.price?.retail_price.currency_code;
        const rate = currency ? rates.get(currency) : undefined;

        if (isPricingTokenType(tokenType) && rate) {
          pricing[pricingFields[tokenType]] = pricePerMillion(entry, rate);
        }
      }

      const chat = tasks.includes("chat");

      return compactObject({
        id,
        name: id,
        features: chat
          ? {
              attachment: tasks.includes("vision"),
              reasoning: entries.some(
                (entry) => entry.properties.generative_apis.reasoning,
              ),
            }
          : undefined,
        pricing: compactObject(pricing),
        modalities: modalities(tasks),
      });
    });
  },
};
