import type Decimal from "decimal.js";
import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  _meta: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
    capabilities: z
      .object({
        function_calling: z.boolean().nullish(),
        structured_output: z.boolean().nullish(),
      })
      .nullish(),
    context_length: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
    reasoning_type: z.string().nullish(),
    knowledge_cutoff: z.string().nullish(),
    release_date: z.string().nullish(),
    huggingface_url: z.string().nullish(),
    pricing: z
      .object({
        currency: z.literal("EUR"),
        input_cost_per_million_eur: z.number().nullish(),
        output_cost_per_million_eur: z.number().nullish(),
        cache_read_cost_per_million_eur: z.number().nullish(),
      })
      .nullish(),
  }),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type TokenPrices = Pick<
  NonNullable<ModelRecord["pricing"]>,
  "input" | "output" | "cache_read"
>;

type CatalogEntry = { name: string; prices: TokenPrices };

const reasoningByType: Record<string, boolean | undefined> = {
  reasoning: true,
  hybrid: true,
  non_reasoning: false,
};

function parseTokenPrice(cell: string, label: string) {
  const match = cell.match(
    new RegExp(`(?:^|, )${label} €(\\d+(?:\\.\\d+)?) / 1M tokens(?:,|$)`),
  );

  return match ? Number(match[1]) : undefined;
}

function parseCatalog(text: string): Map<string, CatalogEntry> {
  const table = markdownTables(text).find(([header]) =>
    header?.includes("Model ID"),
  );
  const idColumn = table?.[0]?.indexOf("Model ID") ?? -1;
  const nameColumn = table?.[0]?.indexOf("Model") ?? -1;
  const priceColumn = table?.[0]?.indexOf("Price") ?? -1;

  if (!table || nameColumn === -1 || priceColumn === -1) {
    throw new Error("Melious model catalog table was not found");
  }

  const catalog = new Map(
    table.slice(1).map((row) => {
      const price = row[priceColumn] ?? "";

      return [
        row[idColumn] ?? "",
        {
          name: (row[nameColumn] ?? "").replace(/^\[(.+)\]\(\S+\)$/, "$1"),
          prices: compactObject({
            input: parseTokenPrice(price, "Input"),
            output: parseTokenPrice(price, "Output"),
            cache_read: parseTokenPrice(price, "Cached input"),
          }),
        },
      ];
    }),
  );

  if (![...catalog.values()].some(({ prices }) => prices.input !== undefined)) {
    throw new Error("Melious model catalog contained no token prices");
  }

  return catalog;
}

function apiPrices(model: ApiModel): TokenPrices {
  const pricing = model._meta.pricing;

  return {
    input: pricing?.input_cost_per_million_eur ?? undefined,
    output: pricing?.output_cost_per_million_eur ?? undefined,
    cache_read: pricing?.cache_read_cost_per_million_eur ?? undefined,
  };
}

function buildRecord(
  model: ApiModel,
  entry: CatalogEntry | undefined,
  eurToUsd: Decimal,
): ModelRecord {
  const meta = model._meta;
  const prices = entry?.prices ?? apiPrices(model);
  const input = filterModalities(meta.input_modalities);
  const context = integerGreaterThanZero(meta.context_length);
  const output = integerGreaterThanZero(meta.max_output_tokens);

  return compactObject({
    id: model.id,
    name: entry?.name || model.id,
    knowledge_cutoff: timestampFromDateInput(meta.knowledge_cutoff),
    release_date: timestampFromDateInput(meta.release_date),
    open_weights: meta.huggingface_url ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: reasoningByType[meta.reasoning_type ?? ""],
      tool_call: meta.capabilities?.function_calling ?? undefined,
      structured_output: meta.capabilities?.structured_output ?? undefined,
    }),
    pricing: compactObject({
      input: convertCurrencyAmount(prices.input, eurToUsd),
      output: convertCurrencyAmount(prices.output, eurToUsd),
      cache_read: convertCurrencyAmount(prices.cache_read, eurToUsd),
    }),
    limit: compactObject({
      context,
      output: output === context ? undefined : output,
    }),
    modalities: compactObject({
      input,
      output: filterModalities(meta.output_modalities),
    }),
  });
}

export const meliousProvider: ProviderDefinition = {
  name: "melious",
  outputDirectory: "data/providers/melious/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(
      "https://api.melious.ai/v1/models?include_meta=true",
      { schema: responseSchema, label: "Melious API error" },
    );

    progress?.tick(`api.melious.ai/v1/models (${response.data.length})`, true);

    const catalog = parseCatalog(
      await fetchText("https://melious.ai/models.md", {
        label: "Melious model catalog error",
      }),
    );

    progress?.tick(`melious.ai/models.md (${catalog.size})`, true);

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");

    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);

    return response.data.map((model) =>
      buildRecord(model, catalog.get(model.id), eurToUsd),
    );
  },
};
