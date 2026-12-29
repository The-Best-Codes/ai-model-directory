import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.jiekou.ai/openai/models";
const modelTypes = ["chat", "embedding", "reranker"] as const;
const hostingFeature = "serverless";
const priceDivisor = new Decimal(10_000);

const priceEntrySchema = z
  .object({ price_per_m_decimal: z.string().nullish() })
  .nullish();

const pricingSchema = z
  .object({
    prompt: priceEntrySchema,
    completion: priceEntrySchema,
    input_cache_read: priceEntrySchema,
    input_cache_write: priceEntrySchema,
    multimodal_input: z
      .array(
        z.object({
          modals: z.array(z.string()),
          input_token_discount_price: z.number().nullish(),
        }),
      )
      .nullish(),
  })
  .nullish();

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  display_name: z.string().nullish(),
  title: z.string().nullish(),
  context_size: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_token_price_per_m: z.number().nullish(),
  output_token_price_per_m: z.number().nullish(),
  pricing: pricingSchema,
  tiered_billing_configs: z
    .array(z.object({ min_tokens: z.number(), pricing: pricingSchema }))
    .nullish(),
  features: z.array(z.string()).nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function priceFromUnits(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return undefined;
  }

  if (value <= 0) {
    return undefined;
  }

  return new Decimal(value).div(priceDivisor).toNumber();
}

function priceFromDecimal(
  entry: z.infer<typeof priceEntrySchema>,
): number | undefined {
  const value = entry?.price_per_m_decimal;

  if (!value) {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gte(0) ? price.toNumber() : undefined;
}

function parsePricing(model: ApiModel) {
  const lowestTier = model.tiered_billing_configs?.toSorted(
    (a, b) => a.min_tokens - b.min_tokens,
  )[0];
  const pricing = lowestTier?.pricing ?? model.pricing;
  const audioInput = pricing?.multimodal_input?.find((entry) =>
    entry.modals.includes("audio"),
  );

  return compactObject({
    input:
      priceFromDecimal(pricing?.prompt) ??
      priceFromUnits(model.input_token_price_per_m),
    output:
      priceFromDecimal(pricing?.completion) ??
      priceFromUnits(model.output_token_price_per_m),
    cache_read: priceFromDecimal(pricing?.input_cache_read),
    cache_write: priceFromDecimal(pricing?.input_cache_write),
    input_audio: priceFromUnits(audioInput?.input_token_discount_price),
  });
}

function parseFeatures(model: ApiModel) {
  const capabilities = model.features?.filter(
    (feature) => feature !== hostingFeature,
  );
  const supports = (...names: string[]) =>
    capabilities?.length ? hasAnyString(capabilities, ...names) : undefined;

  return compactObject({
    attachment: hasAttachmentSource(model.input_modalities),
    reasoning: supports("reasoning"),
    tool_call: supports("function-calling", "function_calling", "tools"),
    structured_output: supports("structured-outputs", "structured_outputs"),
  });
}

function parseOutputLimit(model: ApiModel): number | undefined {
  const context = integerGreaterThanZero(model.context_size);
  const output = integerGreaterThanZero(model.max_output_tokens);

  return context !== undefined && output !== undefined && output >= context
    ? undefined
    : output;
}

export const jiekouProvider: ProviderDefinition = {
  name: "jiekou",
  outputDirectory: "data/providers/jiekou/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", modelTypes.length);

    const models: ModelRecord[] = [];

    for (const modelType of modelTypes) {
      const isChat = modelType === "chat";
      const { data } = await fetchJson(`${modelsUrl}?model_type=${modelType}`, {
        schema: responseSchema,
        headers: withBearerToken(process.env.JIEKOU_API_KEY),
        label: `Jiekou ${modelType} models API error`,
      });

      if (isChat && data.length === 0) {
        throw new Error("Jiekou API returned no chat models");
      }

      progress?.tick(
        `api.jiekou.ai/openai/models ${modelType} (${data.length})`,
        true,
      );

      models.push(
        ...data.map((model) =>
          compactObject({
            id: model.id,
            name: model.display_name?.trim() || model.title?.trim() || model.id,
            release_date: timestampFromUnixSeconds(model.created),
            features: parseFeatures(model),
            pricing: parsePricing(model),
            limit: compactObject({
              context: integerGreaterThanZero(model.context_size),
              output: isChat ? parseOutputLimit(model) : undefined,
            }),
            modalities: compactObject({
              input: filterModalities(model.input_modalities),
              output: isChat
                ? filterModalities(model.output_modalities)
                : undefined,
            }),
          }),
        ),
      );
    }

    return models;
  },
};
