import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const controlCharacterPattern = /[\u0000-\u001f\u007f]/g;

const modelTypes = ["chat", "embedding"] as const;

const placeholderOutputShare = new Decimal("0.9");

const priceEntrySchema = z
  .object({ price_per_m: z.number().nullish() })
  .nullish();

const pricingSchema = z.object({
  completion: priceEntrySchema,
  input_cache_read: priceEntrySchema,
  input_cache_write: priceEntrySchema,
  prompt: priceEntrySchema,
});

const apiModelSchema = z.object({
  created: z.number().nullish(),
  display_name: z.string().nullish(),
  features: z.array(z.string()).nullish(),
  id: z.string(),
  input_modalities: z.array(z.string()).nullish(),
  input_token_price_per_m: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  output_modalities: z.array(z.string()).nullish(),
  output_token_price_per_m: z.number().nullish(),
  pricing: pricingSchema.nullish(),
  tiered_billing_configs: z
    .array(z.object({ min_tokens: z.number(), pricing: pricingSchema }))
    .nullish(),
  context_size: z.number().nullish(),
  title: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function sanitizeName(value: string | null | undefined): string | undefined {
  const sanitized = value?.replace(controlCharacterPattern, "").trim();
  return sanitized && sanitized.length > 0 ? sanitized : undefined;
}

function novitaPrice(value: number | null | undefined): number | undefined {
  const normalized = nonNegativeNumber(value);
  return normalized === undefined
    ? undefined
    : new Decimal(normalized).div(10_000).toNumber();
}

function modelPricing(model: ApiModel, isEmbedding: boolean) {
  const [baseTier] = [...(model.tiered_billing_configs ?? [])].sort(
    (left, right) => left.min_tokens - right.min_tokens,
  );
  const pricing = baseTier?.pricing ?? model.pricing;
  const input = baseTier
    ? baseTier.pricing.prompt?.price_per_m
    : model.input_token_price_per_m;
  const output = baseTier
    ? baseTier.pricing.completion?.price_per_m
    : model.output_token_price_per_m;

  return compactObject({
    input: novitaPrice(input),
    output: isEmbedding ? undefined : novitaPrice(output),
    cache_read: novitaPrice(pricing?.input_cache_read?.price_per_m),
    cache_write: novitaPrice(pricing?.input_cache_write?.price_per_m),
  });
}

function outputLimit(
  context: number | undefined,
  output: number | undefined,
): number | undefined {
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).lte(output);

  return isPlaceholder ? undefined : output;
}

async function fetchModelsOfType(type: (typeof modelTypes)[number]) {
  const url = new URL("https://api.novita.ai/openai/models");
  url.searchParams.set("model_type", type);

  const response = await fetchJson(url, {
    schema: responseSchema,
    headers: withBearerToken(process.env.NOVITA_API_KEY),
    label: `Novita ${type} models API error`,
  });

  return response.data.map((model) => ({
    model,
    isEmbedding: type === "embedding",
  }));
}

export const novitaProvider: ProviderDefinition = {
  name: "novita",
  outputDirectory: "data/providers/novita/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", modelTypes.length);

    const entries = await Promise.all(
      modelTypes.map(async (type) => {
        const models = await fetchModelsOfType(type);
        progress?.tick(`api.novita.ai/openai/models ${type}`, true);
        return models;
      }),
    );

    return entries.flat().map(({ model, isEmbedding }) => {
      const context = integerGreaterThanZero(model.context_size);
      const inputModalities = filterModalities(model.input_modalities);
      const outputModalities = filterModalities(model.output_modalities);
      const features = model.features ?? [];

      return compactObject({
        id: model.id,
        name:
          sanitizeName(model.display_name) ??
          sanitizeName(model.title) ??
          model.id,
        release_date: timestampFromUnixSeconds(model.created ?? undefined),
        features: compactObject({
          attachment:
            inputModalities?.some((modality) => modality !== "text") ??
            undefined,
          reasoning: hasAnyString(features, "reasoning"),
          structured_output: hasAnyString(features, "structured-outputs"),
          tool_call: hasAnyString(features, "function-calling"),
        }),
        pricing: modelPricing(model, isEmbedding),
        limit: compactObject({
          context,
          output: outputLimit(
            context,
            integerGreaterThanZero(model.max_output_tokens),
          ),
        }),
        modalities: compactObject({
          input: inputModalities,
          output: outputModalities,
        }),
      });
    });
  },
};
