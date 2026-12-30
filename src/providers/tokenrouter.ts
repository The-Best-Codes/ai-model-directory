import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceBase = new Decimal(2);

const apiModelSchema = z.object({
  model_name: z.string(),
  tags: z.string().optional(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  completion_ratio_configured: z.boolean().optional(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  image_ratio: z.number().optional(),
  audio_ratio: z.number().optional(),
  audio_completion_ratio: z.number().optional(),
  supported_endpoint_types: z.array(z.string()).optional(),
});

const priceTiersSchema = z
  .array(z.object({ minTokens: z.number(), pricePerUnit: z.number() }))
  .optional();

const tieredPricingSchema = z.object({
  input: priceTiersSchema,
  output: priceTiersSchema,
  cache_read: priceTiersSchema,
  cache_write: priceTiersSchema,
  input_audio: priceTiersSchema,
  input_audio_cache: priceTiersSchema,
});

const responseSchema = z.object({
  success: z.literal(true),
  data: z.array(apiModelSchema).min(1),
  tiered_pricing: z.record(z.string(), tieredPricingSchema).default({}),
  candidates_pricing: z
    .record(z.string(), z.object({ image: z.number().optional() }))
    .default({}),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type TieredPricing = z.infer<typeof tieredPricingSchema>;

function priceFromRatios(
  ...ratios: (number | undefined)[]
): number | undefined {
  let price = priceBase;

  for (const ratio of ratios) {
    if (ratio === undefined || ratio < 0) {
      return undefined;
    }

    price = price.mul(ratio);
  }

  return price.toNumber();
}

function tokenPricing(
  model: ApiModel,
  tiers: TieredPricing | undefined,
  imageOutputPrice: number | undefined,
  outputModalities: readonly ModelModality[] | undefined,
): ModelRecord["pricing"] {
  if (model.quota_type !== 0) {
    return undefined;
  }

  const ratio = model.model_ratio;
  const hasOutputPrice =
    model.completion_ratio_configured !== false || ratio === 0;
  const output = hasOutputPrice
    ? priceFromRatios(ratio, model.completion_ratio)
    : imageOutputPrice;

  if (outputModalities?.every((modality) => modality === "video")) {
    return compactObject({ output });
  }

  const basePrice = (kind: keyof TieredPricing) =>
    tiers?.[kind]?.find(({ minTokens }) => minTokens === 0)?.pricePerUnit;

  return compactObject({
    input: basePrice("input") ?? priceFromRatios(ratio),
    output: basePrice("output") ?? output,
    cache_read:
      basePrice("cache_read") ?? priceFromRatios(ratio, model.cache_ratio),
    cache_write:
      basePrice("cache_write") ??
      priceFromRatios(ratio, model.create_cache_ratio),
    input_audio:
      basePrice("input_audio") ?? priceFromRatios(ratio, model.audio_ratio),
    output_audio: tiers?.input_audio_cache
      ? undefined
      : priceFromRatios(ratio, model.audio_ratio, model.audio_completion_ratio),
  });
}

function knownInputModalities(model: ApiModel): ModelModality[] | undefined {
  const priced: ModelModality[] = [];

  if (model.image_ratio !== undefined) {
    priced.push("image");
  }

  if (model.audio_ratio !== undefined) {
    priced.push("audio");
  }

  return priced.length > 0 ||
    model.supported_endpoint_types?.includes("embeddings")
    ? ["text", ...priced]
    : undefined;
}

export const tokenrouterProvider: ProviderDefinition = {
  name: "tokenrouter",
  outputDirectory: "data/providers/tokenrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://www.tokenrouter.com/backend-api/api/pricing?sort_type=5",
      {
        schema: responseSchema,
        label: "TokenRouter pricing API error",
      },
    );

    progress?.tick(
      `tokenrouter.com/backend-api/api/pricing (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = knownInputModalities(model);
      const output = filterModalities(model.tags?.split(","));

      return compactObject({
        id: model.model_name,
        name: model.model_name,
        features: compactObject({
          attachment: input?.some((modality) => modality !== "text")
            ? true
            : undefined,
        }),
        pricing: tokenPricing(
          model,
          response.tiered_pricing[model.model_name],
          response.candidates_pricing[model.model_name]?.image,
          output,
        ),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
