import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  pricing: z.object({
    currency: z.string(),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    output: priceSchema,
    reasoning: priceSchema,
    cache_read: priceSchema,
    cache_write: priceSchema,
  }),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const documentedFeatures = {
  reasoning: true,
  tool_call: true,
  structured_output: true,
  temperature: true,
};

function convertedPrice(value: string | null | undefined, rate: Decimal) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gt(0)
    ? price.mul(rate).toNumber()
    : undefined;
}

async function fetchDecommissionedIds() {
  const html = await fetchText("https://lucidquery.com/api", {
    label: "LucidQuery API page error",
  });
  const listedIds = [
    ...html.matchAll(
      /<span[^>]*>([a-z0-9.-]+)<\/span>(?:<span[^>]*>(Decommissioned)<\/span>)?/g,
    ),
  ].filter(([, id]) => id?.startsWith("lucid"));

  if (listedIds.length === 0) {
    throw new Error("LucidQuery API page model table was not found");
  }

  return new Set(
    listedIds.filter(([, , status]) => status).map(([, id]) => id),
  );
}

async function fetchDisplayNames() {
  const html = await fetchText("https://lucidquery.com/pricing", {
    label: "LucidQuery pricing page error",
  });
  const names = new Map(
    [
      ...html.matchAll(
        /<div[^>]*>([^<>]+)<\/div><div[^>]*>(lucid[a-z0-9.-]+)<\/div>/g,
      ),
    ].map(([, name, id]) => [id, name]),
  );

  if (names.size === 0) {
    throw new Error("LucidQuery pricing page model names were not found");
  }

  return names;
}

export const lucidqueryProvider: ProviderDefinition = {
  name: "lucidquery",
  outputDirectory: "data/providers/lucidquery/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://api.lucidquery.com/v1/models", {
      schema: responseSchema,
      label: "LucidQuery API error",
    });

    progress?.tick(
      `api.lucidquery.com/v1/models (${response.data.length})`,
      true,
    );

    const decommissionedIds = await fetchDecommissionedIds();

    progress?.tick(
      `lucidquery.com/api (${decommissionedIds.size} decommissioned)`,
      true,
    );

    const names = await fetchDisplayNames();

    progress?.tick(`lucidquery.com/pricing (${names.size})`, true);

    const activeModels = response.data.filter(
      (model) => !decommissionedIds.has(model.id),
    );

    if (activeModels.length === 0) {
      throw new Error("LucidQuery returned no active models");
    }

    return Promise.all(
      activeModels.map(async (model) => {
        const rate = await fetchCurrencyExchangeRate(
          model.pricing.currency,
          "usd",
        );

        return compactObject({
          id: model.id,
          name: names.get(model.id) ?? model.id,
          release_date: timestampFromUnixSeconds(model.created),
          features: documentedFeatures,
          pricing: compactObject({
            input: convertedPrice(model.pricing.input, rate),
            output: convertedPrice(model.pricing.output, rate),
            reasoning: convertedPrice(model.pricing.reasoning, rate),
            cache_read:
              model.pricing.cache_read === model.pricing.input
                ? undefined
                : convertedPrice(model.pricing.cache_read, rate),
            cache_write: convertedPrice(model.pricing.cache_write, rate),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(model.max_input_tokens),
            output: integerGreaterThanZero(model.max_output_tokens),
          }),
          modalities: { input: ["text" as const], output: ["text" as const] },
        });
      }),
    );
  },
};
