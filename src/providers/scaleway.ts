import Decimal from "decimal.js";
import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogUrl =
  "https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products";

const supportedModelsUrl =
  "https://raw.githubusercontent.com/scaleway/docs-content/main/pages/generative-apis/model-capabilities/supported-models.mdx";

const pageSize = 100;

const unavailableStatuses = new Set(["end_of_life", "retired"]);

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

function parseYesNo(value: string | undefined) {
  if (value === "Yes") return true;
  if (value === "No") return false;
  return undefined;
}

function parseContextWindows(text: string) {
  const table = markdownTables(text).find(([header]) =>
    header?.includes("Model name"),
  );
  const contextColumn =
    table?.[0]?.findIndex((cell) => /^maximum context window/i.test(cell)) ??
    -1;

  if (!table || contextColumn === -1) {
    throw new Error("Scaleway supported models table was not found");
  }

  return new Map(
    table
      .slice(1)
      .map((row) => [row[0], parseScaledNumber(row[contextColumn] ?? "")]),
  );
}

function parseModelSections(text: string) {
  return new Map(
    text
      .split(/^### /m)
      .slice(1)
      .map((section) => {
        const attributes = new Map(
          markdownTables(section)
            .flat()
            .map(([attribute, value]) => [attribute, value]),
        );

        return [
          section.split("\n")[0]?.trim().toLowerCase(),
          {
            output: parseScaledNumber(
              attributes.get("Maximum output (tokens) - Serverless") ?? "",
            ),
            toolCall: parseYesNo(attributes.get("Supports function calling")),
            structuredOutput: parseYesNo(
              attributes.get("Supports structured output"),
            ),
            video: attributes.has("Supported video formats"),
            openWeights:
              /Hugging Face model card.*\(https:\/\/huggingface\.co\//.test(
                section,
              )
                ? true
                : undefined,
          },
        ];
      }),
  );
}

function modalities(tasks: string[], video: boolean) {
  if (tasks.includes("chat")) {
    const input: ModelModality[] = [
      "text",
      ...(tasks.includes("vision") ? (["image"] as const) : []),
      ...(video ? (["video"] as const) : []),
    ];

    return { input, output: ["text" as const] };
  }

  if (tasks.includes("embeddings")) {
    return { input: ["text" as const] };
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
    progress?.beginPhase("fetching", 2);

    const products = (await fetchProducts()).filter(
      (product) =>
        product.properties.generative_apis.consumption_mode === "realtime" &&
        !unavailableStatuses.has(product.status),
    );

    if (products.length === 0) {
      throw new Error("Scaleway product catalog returned no available models");
    }

    const byModel = Map.groupBy(products, (product) => product.product);

    progress?.tick(`api.scaleway.com/product-catalog (${byModel.size})`, true);

    const documentation = await fetchText(supportedModelsUrl, {
      label: "Scaleway supported models docs error",
    });
    const contextWindows = parseContextWindows(documentation);
    const sections = parseModelSections(documentation);

    progress?.tick(`github.com/scaleway/docs-content (${sections.size})`, true);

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
      const documented = sections.get(id);

      return compactObject({
        id,
        name: id,
        open_weights: documented?.openWeights,
        features: compactObject({
          attachment: chat ? tasks.includes("vision") : undefined,
          reasoning: chat
            ? entries.some(
                (entry) => entry.properties.generative_apis.reasoning,
              )
            : undefined,
          tool_call: documented?.toolCall,
          structured_output: documented?.structuredOutput,
        }),
        limit: compactObject({
          context: contextWindows.get(id),
          output: documented?.output,
        }),
        pricing: compactObject(pricing),
        modalities: modalities(tasks, documented?.video ?? false),
      });
    });
  },
};
