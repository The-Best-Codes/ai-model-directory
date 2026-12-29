import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiBaseUrl = "https://api.fastrouter.ai/api/v1";
const catalogImportDate = "2025-02-12";

const pricingSchema = z.object({
  prompt: z.string().nullish(),
  completion: z.string().nullish(),
  input_cache_read: z.string().nullish(),
  input_cache_write: z.string().nullish(),
  internal_reasoning: z.string().nullish(),
  reasoning: z.string().nullish(),
  audio_input: z.string().nullish(),
  audio_output: z.string().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number(),
  is_active: z.boolean().optional(),
  context_length: z.number().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).optional().default([]),
    output_modalities: z.array(z.string()).optional().default([]),
  }),
  pricing: pricingSchema,
  top_provider: z
    .object({
      context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const modelsResponseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
});

const offersResponseSchema = z
  .array(z.object({ model_id: z.string(), pricing: pricingSchema }))
  .min(1);

type ApiModel = z.infer<typeof apiModelSchema>;
type ApiPricing = z.infer<typeof pricingSchema>;
type PriceField = keyof ApiPricing;

function positivePrice(
  pricing: ApiPricing,
  field: PriceField,
): number | undefined {
  return pricePerMillion(pricing[field]) || undefined;
}

function lowestPrice(
  offers: readonly ApiPricing[],
  field: PriceField,
): number | undefined {
  const prices = offers.flatMap((offer) => positivePrice(offer, field) ?? []);
  return prices.length > 0 ? Math.min(...prices) : undefined;
}

function tokenPricing(
  model: ApiModel,
  offers: readonly ApiPricing[],
): ModelRecord["pricing"] {
  if (model.id.endsWith(":free")) {
    return compactObject({
      input: pricePerMillion(model.pricing.prompt),
      output: pricePerMillion(model.pricing.completion),
      cache_read: pricePerMillion(model.pricing.input_cache_read),
      cache_write: pricePerMillion(model.pricing.input_cache_write),
    });
  }

  if (model.architecture.output_modalities.every((value) => value === "audio"))
    return undefined;

  const input =
    positivePrice(model.pricing, "prompt") ?? lowestPrice(offers, "prompt");
  if (input === undefined) return undefined;

  const candidates = [model.pricing, ...offers].filter(
    (offer) => positivePrice(offer, "prompt") === input,
  );
  const output =
    positivePrice(model.pricing, "completion") ??
    lowestPrice(candidates, "completion");
  const matching = candidates.filter(
    (offer) => positivePrice(offer, "completion") === output,
  );

  return compactObject({
    input,
    output,
    reasoning:
      lowestPrice(matching, "internal_reasoning") ??
      lowestPrice(matching, "reasoning"),
    cache_read: lowestPrice(matching, "input_cache_read"),
    cache_write: lowestPrice(matching, "input_cache_write"),
    input_audio: lowestPrice(matching, "audio_input"),
    output_audio: lowestPrice(matching, "audio_output"),
  });
}

function tokenLimit(model: ApiModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(
    model.context_length ?? model.top_provider?.context_length,
  );
  const output = integerGreaterThanZero(
    model.top_provider?.max_completion_tokens,
  );
  const outputIsShareOfContext =
    context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul("0.9").floor().lte(output);

  return compactObject({
    context,
    output: outputIsShareOfContext ? undefined : output,
  });
}

function releaseDate(created: number): string | undefined {
  const isCatalogImport = new Date(created * 1000)
    .toISOString()
    .startsWith(catalogImportDate);
  return isCatalogImport ? undefined : timestampFromUnixSeconds(created);
}

function chatFeatures(parameters: readonly string[]): ModelRecord["features"] {
  if (parameters.length === 0) return {};

  return {
    reasoning:
      hasAnyString(
        parameters,
        "reasoning",
        "reasoning_effort",
        "include_reasoning",
        "thinking",
        "enable_thinking",
      ) || undefined,
    tool_call: hasAnyString(
      parameters,
      "tools",
      "tool_choice",
      "parallel_tool_calls",
    ),
    structured_output: hasAnyString(
      parameters,
      "structured_outputs",
      "response_format",
      "response_schema",
    ),
    temperature: hasAnyString(parameters, "temperature"),
  };
}

function toModelRecord(
  model: ApiModel,
  offers: readonly ApiPricing[],
): ModelRecord {
  const { input_modalities: inputs, output_modalities: outputs } =
    model.architecture;
  const pricing = tokenPricing(model, offers);
  const isTextToText = inputs.includes("text") && outputs.includes("text");
  const isChat = isTextToText && !outputs.includes("image");

  return compactObject({
    id: model.id,
    name: model.name.trim(),
    release_date: releaseDate(model.created),
    features: compactObject({
      attachment: hasAttachmentSource(inputs),
      ...(isChat ? chatFeatures(model.supported_parameters ?? []) : {}),
    }),
    pricing,
    limit: pricing || isTextToText ? tokenLimit(model) : undefined,
    modalities: compactObject({
      input: filterModalities(inputs),
      output: filterModalities(outputs),
    }),
  });
}

export const fastrouterProvider: ProviderDefinition = {
  name: "fastrouter",
  outputDirectory: "data/providers/fastrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const headers = withBearerToken(process.env.FASTROUTER_API_KEY);

    const { data } = await fetchJson(`${apiBaseUrl}/models`, {
      schema: modelsResponseSchema,
      headers,
      label: "FastRouter API error",
    });
    progress?.tick(`api.fastrouter.ai/api/v1/models (${data.length})`, true);

    const offers = await fetchJson(`${apiBaseUrl}/providerModels`, {
      schema: offersResponseSchema,
      headers,
      label: "FastRouter provider models API error",
    });
    progress?.tick(
      `api.fastrouter.ai/api/v1/providerModels (${offers.length})`,
      true,
    );

    const offersByModel = Map.groupBy(offers, (offer) => offer.model_id);

    return data
      .filter((model) => model.is_active !== false)
      .map((model) =>
        toModelRecord(
          model,
          (offersByModel.get(model.id) ?? []).map((offer) => offer.pricing),
        ),
      );
  },
};
