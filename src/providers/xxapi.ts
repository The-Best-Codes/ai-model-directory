import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const quotaPerMillionTokens = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const variantSuffixPattern = /-(?:20\d{6}|[24]k)$/;
const cacheWriteFreeModelPattern = /^gpt-/;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;

const apiModelSchema = z.object({
  model_name: z.string(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  enable_groups: z.array(z.string()).optional(),
  supported_endpoint_types: z.array(z.string()).optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number()),
});

const statusSchema = z.object({ data: z.object({ price: z.number() }) });

type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const ignoredExpressionKeys = new Set(["cc1h", "img_o"]);

const servedVersions = new Map([
  ["deepseek-flash", "deepseek-v4-1-flash-1214"],
  ["deepseek-v4-pro", "deepseek-v4-pro-0813"],
]);

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function openrouterKey(modelName: string): string {
  const key = normalizeKey(modelName).replace(variantSuffixPattern, "");

  return servedVersions.get(key) ?? key;
}

function groupMultiplier(
  groups: readonly string[] | undefined,
  ratios: Record<string, number>,
): Decimal {
  if (!groups || groups.length === 0 || groups.includes("default")) {
    return new Decimal(ratios.default ?? 1);
  }

  const known = groups
    .map((group) => ratios[group])
    .filter((ratio): ratio is number => ratio !== undefined && ratio >= 0);

  return known.length > 0 ? Decimal.min(...known) : new Decimal(1);
}

function expressionPricing(
  expression: string,
  usdPerQuota: Decimal,
): Pricing | undefined {
  const body = expression.match(firstTierPattern)?.[1];

  if (!body) {
    return undefined;
  }

  const pricing: Pricing = {};

  for (const term of body.split("+")) {
    const match = term.trim().match(expressionTermPattern);

    if (!match) {
      return undefined;
    }

    const key = expressionKeys.get(match[1]!);

    if (key) {
      pricing[key] = new Decimal(match[2]!).mul(usdPerQuota).toNumber();
    } else if (!ignoredExpressionKeys.has(match[1]!)) {
      return undefined;
    }
  }

  return pricing.input === undefined ? undefined : pricing;
}

function ratioPricing(
  model: z.infer<typeof apiModelSchema>,
  usdPerRatio: Decimal,
): Pricing | undefined {
  if (model.quota_type !== 0 || model.model_ratio === unsetModelRatio) {
    return undefined;
  }

  const input = usdPerRatio.mul(model.model_ratio);
  const price = (multiplier: number | undefined) =>
    multiplier === undefined || multiplier <= 0
      ? undefined
      : input.mul(multiplier).toNumber();

  return compactObject({
    input: input.toNumber(),
    output: price(model.completion_ratio),
    cache_read: model.cache_ratio === 1 ? undefined : price(model.cache_ratio),
    cache_write: price(model.create_cache_ratio),
  });
}

function modelPricing(
  model: z.infer<typeof apiModelSchema>,
  usdPerGroupQuota: Decimal,
): Pricing | undefined {
  const pricing = model.billing_expr
    ? expressionPricing(model.billing_expr, usdPerGroupQuota)
    : ratioPricing(model, quotaPerMillionTokens.mul(usdPerGroupQuota));

  return pricing && cacheWriteFreeModelPattern.test(model.model_name)
    ? compactObject({ ...pricing, cache_write: undefined })
    : pricing;
}

export const xxapiProvider: ProviderDefinition = {
  name: "xxapi",
  outputDirectory: "data/providers/xxapi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://xxapi.ai/api/pricing", {
      schema: responseSchema,
      label: "xxapi pricing API error",
    });

    progress?.tick(`xxapi.ai/api/pricing (${response.data.length})`, true);

    const status = await fetchJson("https://xxapi.ai/api/status", {
      schema: statusSchema,
      label: "xxapi status API error",
    });
    const toUsd = await fetchCurrencyExchangeRate("cny", "usd");
    const usdPerQuota = new Decimal(status.data.price).mul(toUsd);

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
      const matched = openrouterByKey.get(openrouterKey(model.model_name));
      const usdPerGroupQuota = usdPerQuota.mul(
        groupMultiplier(model.enable_groups, response.group_ratio),
      );

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: modelPricing(model, usdPerGroupQuota),
        limit: matched?.limit,
        modalities:
          matched?.modalities ??
          (model.supported_endpoint_types?.includes("image-generation")
            ? { output: ["image" as const] }
            : undefined),
      });
    });
  },
};
