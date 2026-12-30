import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const usdPerModelRatio = new Decimal(2);
const unsetModelRatio = 37.5;
const priceSignificantDigits = 12;

const outputModalityByModelType = new Map<number, ModelModality>([
  [1, "text"],
  [2, "image"],
  [3, "video"],
  [4, "audio"],
]);
const tokenPricedModelTypes = new Set([1, 2]);

const textTierSchema = z.object({
  period: z.string().optional(),
  input_price_usd_per_1m: z.number(),
  output_price_usd_per_1m: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
});

const apiModelSchema = z.object({
  model_name: z.string(),
  display_name: z.string().nullish(),
  model_type: z.number(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  audio_input_price_usd_per_1m: z.number().optional(),
  text_tiers: z.array(textTierSchema).nullish(),
  enable_groups: z.array(z.string()).optional(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number()),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type Pricing = NonNullable<ModelRecord["pricing"]>;

function normalizeKey(id: string): string {
  return id
    .split("/")
    .at(-1)!
    .toLowerCase()
    .replace(/[.:\s]/g, "-");
}

function specificDisplayName(model: ApiModel): string | undefined {
  const name = model.display_name?.trim();

  if (!name) {
    return undefined;
  }

  const isMissingVersion = /\d/.test(model.model_name) && !/\d/.test(name);
  const isOnlyFamilyName = normalizeKey(model.model_name).startsWith(
    `${normalizeKey(name)}-`,
  );

  return isMissingVersion || isOnlyFamilyName ? undefined : name;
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

function tokenPricing(
  model: ApiModel,
  groupRatio: Decimal,
): Pricing | undefined {
  if (
    model.quota_type !== 0 ||
    model.model_ratio === unsetModelRatio ||
    !tokenPricedModelTypes.has(model.model_type)
  ) {
    return undefined;
  }

  const tier =
    model.text_tiers?.find(({ period }) => period === "offpeak") ??
    model.text_tiers?.[0];
  const ratioInput = usdPerModelRatio.mul(model.model_ratio);
  const input = new Decimal(tier?.input_price_usd_per_1m ?? ratioInput);
  const output = new Decimal(
    tier?.output_price_usd_per_1m ?? ratioInput.mul(model.completion_ratio),
  );
  const { cache_ratio, create_cache_ratio } = tier ?? model;
  const price = (value: Decimal) =>
    value
      .mul(groupRatio)
      .toSignificantDigits(priceSignificantDigits)
      .toNumber();
  const inputMultiple = (multiplier: number | undefined) =>
    multiplier === undefined || multiplier <= 0
      ? undefined
      : price(input.mul(multiplier));

  return compactObject({
    input: price(input),
    output: output.gt(0) ? price(output) : undefined,
    cache_read: cache_ratio === 1 ? undefined : inputMultiple(cache_ratio),
    cache_write: inputMultiple(create_cache_ratio),
    input_audio:
      model.audio_input_price_usd_per_1m === undefined
        ? undefined
        : price(new Decimal(model.audio_input_price_usd_per_1m)),
  });
}

export const toapisProvider: ProviderDefinition = {
  name: "toapis",
  outputDirectory: "data/providers/toapis/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://toapis.com/api/pricing", {
      schema: responseSchema,
      label: "ToAPIs pricing API error",
    });

    progress?.tick(`toapis.com/api/pricing (${response.data.length})`, true);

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
      const matched = openrouterByKey.get(
        normalizeKey(model.model_name).replace(/-official$/, ""),
      );
      const outputModality = outputModalityByModelType.get(model.model_type);

      return compactObject({
        id: model.model_name,
        name: specificDisplayName(model) ?? matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: tokenPricing(
          model,
          groupMultiplier(model.enable_groups, response.group_ratio),
        ),
        limit: matched?.limit,
        modalities:
          matched?.modalities ??
          (outputModality ? { output: [outputModality] } : undefined),
      });
    });
  },
};
