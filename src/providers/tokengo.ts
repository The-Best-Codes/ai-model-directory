import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const offPeakTierPattern = /^off\s*-?peak$/i;
const tierPattern = /tier\(\s*"([^"]*)"\s*,([^)]*)\)/g;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;

const apiModelSchema = z.object({
  model_name: z.string(),
  display_name: z.string().optional(),
  capabilities: z.string().optional(),
  input_price: z.number().optional(),
  output_price: z.number().optional(),
  cache_read_price: z.number().optional(),
  cache_write_price: z.number().optional(),
  enable_groups: z.array(z.string()).optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number()),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const ignoredExpressionKeys = new Set(["cc1h", "img_o"]);

const modalitiesByCapability: Record<string, ModelRecord["modalities"]> = {
  video_generation: { input: ["text", "image", "video"], output: ["video"] },
};

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function normalizeName(name: string): string {
  return name.split(": ").at(-1)!.toLowerCase().replace(/[\s-]/g, "");
}

function groupMultiplier(
  groups: readonly string[] | undefined,
  ratios: Record<string, number>,
): Decimal {
  const known = (groups ?? [])
    .map((group) => ratios[group])
    .filter((ratio): ratio is number => ratio !== undefined && ratio >= 0);

  return known.length > 0 ? Decimal.min(...known) : new Decimal(1);
}

function expressionPricing(
  expression: string,
  groupRatio: Decimal,
): Pricing | undefined {
  const tiers = [...expression.matchAll(tierPattern)];
  const body = (tiers.find(([, name]) => offPeakTierPattern.test(name!)) ??
    tiers[0])?.[2];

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
    } else if (!ignoredExpressionKeys.has(match[1]!)) {
      return undefined;
    }
  }

  return pricing.input === undefined ? undefined : pricing;
}

function flatPricing(
  model: ApiModel,
  groupRatio: Decimal,
): Pricing | undefined {
  if (!model.input_price) {
    return undefined;
  }

  const price = (value: number | undefined) =>
    value ? groupRatio.mul(value).toNumber() : undefined;

  return compactObject({
    input: price(model.input_price),
    output: price(model.output_price),
    cache_read: price(model.cache_read_price),
    cache_write: price(model.cache_write_price),
  });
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

export const tokengoProvider: ProviderDefinition = {
  name: "tokengo",
  outputDirectory: "data/providers/tokengo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.tokengo.com/api/pricing", {
      schema: responseSchema,
      label: "TokenGo pricing API error",
    });

    progress?.tick(
      `api.tokengo.com/api/pricing (${response.data.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();
    const openrouterByName = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }

      if (model.name) {
        openrouterByName.set(normalizeName(model.name), model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched =
        openrouterByKey.get(normalizeKey(model.model_name)) ??
        openrouterByName.get(normalizeName(model.display_name ?? ""));
      const groupRatio = groupMultiplier(
        model.enable_groups,
        response.group_ratio,
      );

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.display_name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: model.billing_expr
          ? expressionPricing(model.billing_expr, groupRatio)
          : flatPricing(model, groupRatio),
        limit: withoutPlaceholderOutput(matched?.limit),
        modalities:
          matched?.modalities ??
          modalitiesByCapability[model.capabilities ?? ""],
      });
    });
  },
};
