import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const usdPerModelRatio = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;

const apiModelSchema = z.object({
  model_name: z.string(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  standard_group_ratio: z.number().positive(),
  billing_expr: z.string().nullish(),
});

const responseSchema = z.object({
  pricing: z.array(apiModelSchema).min(1),
});

type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const ignoredExpressionKeyPattern = /^(?:cc\d+h|img_o)$/;

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function expressionPricing(
  expression: string,
  groupRatio: Decimal,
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
      pricing[key] = groupRatio.mul(match[2]!).toNumber();
    } else if (!ignoredExpressionKeyPattern.test(match[1]!)) {
      return undefined;
    }
  }

  return pricing.input === undefined ? undefined : pricing;
}

function ratioPricing(
  model: z.infer<typeof apiModelSchema>,
  groupRatio: Decimal,
): Pricing | undefined {
  if (model.quota_type !== 0 || model.model_ratio === unsetModelRatio) {
    return undefined;
  }

  const input = usdPerModelRatio.mul(model.model_ratio).mul(groupRatio);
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

export const teapotRouterProvider: ProviderDefinition = {
  name: "teapot-router",
  outputDirectory: "data/providers/teapot-router/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://teapotrouter.com/api/pricing", {
      schema: responseSchema,
      label: "Teapot Router pricing API error",
    });

    progress?.tick(
      `teapotrouter.com/api/pricing (${response.pricing.length})`,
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

    return response.pricing.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.model_name));
      const groupRatio = new Decimal(model.standard_group_ratio);

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: model.billing_expr
          ? expressionPricing(model.billing_expr, groupRatio)
          : ratioPricing(model, groupRatio),
        limit: matched?.limit,
        modalities: matched?.modalities,
      });
    });
  },
};
