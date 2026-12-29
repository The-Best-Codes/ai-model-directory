import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const quotaPerMillionTokens = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const offPeakTierPattern = /tier\(\s*"off_?peak"\s*,([^)]*)\)/;
const expressionTermPattern = /^(p|c|cr|cc)\s*\*\s*(\d+(?:\.\d+)?)$/;

const passthroughSuffixPattern = /__pt\d+$/;
const dateSuffixPattern = /-20\d{6}$/;
const servedByPattern = /now served by (\S+)/;
const autoRouterPattern = /^modelis-auto(?::(\w+))?$/;
const defaultAutoTier = "standard";

const apiModelSchema = z.object({
  model_name: z.string(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  description: z.string().optional(),
  tags: z.string().optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const statusSchema = z.object({
  data: z.object({ stripe_unit_price: z.number().positive() }),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function expressionPricing(
  expression: string,
  usdPerQuota: Decimal,
): Pricing | undefined {
  const body = (expression.match(offPeakTierPattern) ??
    expression.match(firstTierPattern))?.[1];

  if (!body) {
    return undefined;
  }

  const pricing: Pricing = {};

  for (const term of body.split("+")) {
    const match = term.trim().match(expressionTermPattern);
    const key = match ? expressionKeys.get(match[1]!) : undefined;

    if (!match || !key) {
      return undefined;
    }

    pricing[key] = new Decimal(match[2]!).mul(usdPerQuota).toNumber();
  }

  return pricing;
}

function ratioPricing(
  model: ApiModel,
  usdPerQuota: Decimal,
): Pricing | undefined {
  if (model.quota_type !== 0 || model.model_ratio === unsetModelRatio) {
    return undefined;
  }

  const input = quotaPerMillionTokens.mul(usdPerQuota).mul(model.model_ratio);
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

function billedModel(model: ApiModel, models: readonly ApiModel[]): ApiModel {
  const autoRouter = model.model_name.match(autoRouterPattern);

  if (!autoRouter) {
    return model;
  }

  const prefix = `auto-${autoRouter[1] ?? defaultAutoTier}__`;

  return (
    models.find(({ model_name }) => model_name.startsWith(prefix)) ?? model
  );
}

function modelPricing(
  model: ApiModel,
  usdPerQuota: Decimal,
): Pricing | undefined {
  return model.billing_expr
    ? expressionPricing(model.billing_expr, usdPerQuota)
    : ratioPricing(model, usdPerQuota);
}

function tagModalities(tags: readonly string[]): ModelModality[] | undefined {
  return tags.includes("vision") ? ["text", "image"] : undefined;
}

function withoutPlaceholderOutput(
  limit: ModelRecord["limit"],
): ModelRecord["limit"] {
  const isShareOfContext =
    limit?.context !== undefined &&
    new Decimal(limit.context)
      .mul(0.9)
      .floor()
      .eq(limit.output ?? 0);

  return isShareOfContext ? { context: limit.context } : limit;
}

export const modelisProvider: ProviderDefinition = {
  name: "modelis",
  outputDirectory: "data/providers/modelis/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://modelishub.com/api/pricing", {
      schema: responseSchema,
      label: "Modelis pricing API error",
    });

    progress?.tick(
      `modelishub.com/api/pricing (${response.data.length})`,
      true,
    );

    const status = await fetchJson("https://modelishub.com/api/status", {
      schema: statusSchema,
      label: "Modelis status API error",
    });
    const usdPerQuota = new Decimal(status.data.stripe_unit_price);

    progress?.tick(
      `top-up rate ($${status.data.stripe_unit_price} per quota dollar)`,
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

    const servedModelIds = new Map(
      response.data.flatMap((model) => {
        const servedBy = model.description?.match(servedByPattern)?.[1];
        return servedBy ? [[model.model_name, servedBy] as const] : [];
      }),
    );

    return response.data.map((model) => {
      const baseId = model.model_name.replace(passthroughSuffixPattern, "");
      const findModel = (id: string) =>
        openrouterByKey.get(normalizeKey(id.replace(dateSuffixPattern, "")));
      const matched = findModel(servedModelIds.get(baseId) ?? baseId);
      const tags = (model.tags ?? "")
        .split(",")
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag.length > 0);
      const input = matched?.modalities?.input ?? tagModalities(tags);

      return compactObject({
        id: model.model_name,
        name: findModel(baseId)?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: compactObject({
          ...matched?.features,
          attachment:
            matched?.features?.attachment ??
            (input ? input.length > 1 : undefined),
          reasoning:
            matched?.features?.reasoning ??
            (tags.includes("reasoning") || undefined),
        }),
        pricing: modelPricing(billedModel(model, response.data), usdPerQuota),
        limit: withoutPlaceholderOutput(matched?.limit),
        modalities: compactObject({
          input,
          output: matched?.modalities?.output,
        }),
      });
    });
  },
};
