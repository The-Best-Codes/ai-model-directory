import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { allModalities } from "./helpers.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingEntrySchema = z.object({
  unit_name: z.string(),
  unit_size: z.number(),
  unit_price_usd: z.number(),
});

const pricingTierSchema = z.object({
  details_v2: z.record(z.string(), pricingEntrySchema),
});

const modelSchema = z.object({
  id: z.string(),
  name: z.string(),
  features: z.array(z.string()),
  retirement_at: z.string(),
  release_at: z.string(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
    schema_output: z.object({ supported: z.boolean() }).nullish(),
    function_calling: z.object({ supported: z.boolean() }).nullish(),
    reasoning: z.object({ supported: z.boolean() }).nullish(),
    content_cache: z.object({ supported: z.boolean() }).nullish(),
  }),
  model_constraints: z.object({
    context_length: z.number().nullish(),
    max_tokens: z.number().nullish(),
    max_completion_tokens: z.number().nullish(),
  }),
  pricing_rules_v2: z.array(pricingTierSchema),
});

const marketResponseSchema = z.object({
  data: z.array(modelSchema).min(1),
});

const availabilityResponseSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), service_status: z.string() }))
    .min(1),
});

type MarketModel = z.infer<typeof modelSchema>;

type PricingMap = Record<string, number | undefined>;

const apiBaseUrl = "https://api.qnaigc.com/v1";
const tokenMultiplier = 1000;
const placeholderOutputShare = 0.9;

function mapModality(value: string): ModelModality | undefined {
  const normalized = value.toLowerCase();

  if (normalized === "document") {
    return "file";
  }

  return allModalities.includes(normalized as ModelModality)
    ? (normalized as ModelModality)
    : undefined;
}

function isRetired(model: MarketModel): boolean {
  return (
    model.retirement_at !== "" &&
    Date.parse(`${model.retirement_at}T23:59:59+08:00`) < Date.now()
  );
}

function isPricedPerRequestOnly(model: MarketModel): boolean {
  const entries = model.pricing_rules_v2.flatMap((tier) =>
    Object.values(tier.details_v2),
  );

  return (
    entries.length > 0 && entries.every((entry) => entry.unit_name === "time")
  );
}

function parseFeatures(model: MarketModel) {
  const { reasoning, function_calling, schema_output } = model.architecture;
  const hasReportedSupport = [reasoning, function_calling, schema_output].some(
    (capability) => capability?.supported,
  );
  const resolve = (
    capability: { supported: boolean } | null | undefined,
    tag: string,
  ) =>
    model.features.includes(tag) ||
    (hasReportedSupport ? capability?.supported : undefined);

  return {
    reasoning: resolve(reasoning, "深度思考"),
    tool_call: resolve(function_calling, "工具调用"),
    structured_output: resolve(schema_output, "结构化输出"),
  };
}

function parseOutputLimit(
  constraints: MarketModel["model_constraints"],
): number | undefined {
  const context = integerGreaterThanZero(constraints.context_length);

  return [constraints.max_completion_tokens, constraints.max_tokens]
    .map((value) => integerGreaterThanZero(value))
    .find(
      (value) =>
        value !== undefined &&
        (context === undefined ||
          new Decimal(context).mul(placeholderOutputShare).gt(value)),
    );
}

function extractPricing(
  pricingRules: z.infer<typeof pricingTierSchema>[],
): PricingMap {
  const result: PricingMap = {};
  const keys = new Set<string>();

  for (const tier of pricingRules) {
    for (const key of Object.keys(tier.details_v2)) {
      keys.add(key);
    }
  }

  for (const key of [...keys].sort()) {
    for (const tier of pricingRules) {
      const entry = tier.details_v2[key];
      if (entry && entry.unit_name === "token" && entry.unit_size === 1000) {
        const price = nonNegativeNumber(
          new Decimal(entry.unit_price_usd).mul(tokenMultiplier).toNumber(),
        );
        if (price !== undefined) {
          if (result[key] === undefined || price < result[key]!) {
            result[key] = price;
          }
        }
      }
    }
  }

  return result;
}

const inputKeys = [
  "input",
  "ncache",
  "ncache_offpeak",
  "nth_input",
  "t_input",
] as const;
const outputKeys = [
  "output",
  "output_offpeak",
  "nth_output",
  "th_output",
  "i_output",
] as const;
const cacheReadKeys = ["cache", "cache_offpeak", "cache_read"] as const;
const cacheWriteKeys = ["c_cache", "cache_write"] as const;

function findPrice(
  pricing: PricingMap,
  candidates: readonly string[],
): number | undefined {
  for (const key of candidates) {
    if (pricing[key] !== undefined) {
      return pricing[key];
    }
  }
  return undefined;
}

export const qiniuProvider: ProviderDefinition = {
  name: "qiniu",
  outputDirectory: "data/providers/qiniu/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const { data: models } = await fetchJson(`${apiBaseUrl}/market/models`, {
      schema: marketResponseSchema,
      label: "Qiniu market models error",
    });

    progress?.tick(`qiniu market (${models.length} models)`, true);

    const availability = await fetchJson(`${apiBaseUrl}/models`, {
      schema: availabilityResponseSchema,
      label: "Qiniu models error",
    });
    const availableIds = new Set(
      availability.data
        .filter((model) => model.service_status === "available")
        .map((model) => model.id),
    );

    progress?.tick(`qiniu availability (${availableIds.size} models)`, true);

    return models
      .filter(
        (model) =>
          !isPricedPerRequestOnly(model) &&
          (!isRetired(model) || availableIds.has(model.id)),
      )
      .map((model) => {
        const pricing = extractPricing(model.pricing_rules_v2);
        const inputModalities = parseModalities(
          model.architecture.input_modalities,
        );
        const outputModalities = parseModalities(
          model.architecture.output_modalities,
        );
        const inputPrice = findPrice(pricing, inputKeys);
        const outputPrice = findPrice(pricing, outputKeys);
        const hasTokenPrice =
          inputPrice !== undefined || outputPrice !== undefined;

        return compactObject({
          id: model.id,
          name: model.name,
          release_date: timestampFromDateInput(model.release_at),
          features: compactObject({
            attachment: hasNonTextModality(inputModalities),
            ...parseFeatures(model),
          }),
          pricing: hasTokenPrice
            ? compactObject({
                input: inputPrice,
                output: outputPrice,
                cache_read: findPrice(pricing, cacheReadKeys),
                cache_write: findPrice(pricing, cacheWriteKeys),
                input_audio: pricing.a_input,
              })
            : undefined,
          limit: hasTokenPrice
            ? compactObject({
                context: integerGreaterThanZero(
                  model.model_constraints.context_length,
                ),
                output: parseOutputLimit(model.model_constraints),
              })
            : undefined,
          modalities: compactObject({
            input: inputModalities,
            output: outputModalities,
          }),
        });
      });
  },
};

function parseModalities(
  values: readonly string[] | null | undefined,
): ModelModality[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }

  const unique = new Set<ModelModality>();

  for (const value of values) {
    const mapped = mapModality(value);
    if (mapped) {
      unique.add(mapped);
    }
  }

  return unique.size > 0
    ? allModalities.filter((entry) => unique.has(entry))
    : undefined;
}

function hasNonTextModality(
  modalities: ModelModality[] | undefined,
): boolean | undefined {
  if (!modalities) {
    return undefined;
  }

  return modalities.some((m) => m !== "text") || undefined;
}
