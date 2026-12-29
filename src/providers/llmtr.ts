import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  supported_parameters: z.array(z.string()),
  pricing: z.object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    internal_reasoning: z.string().optional(),
    audio: z.string().optional(),
    request: z.string().optional(),
  }),
});

const catalogModelSchema = z.object({
  canonicalId: z.string(),
  name: z.string(),
  maxOutputTokens: z.number().nullish(),
  modalities: z.array(z.string()),
  capabilities: z.array(z.string()),
  isClosed: z.boolean(),
  primaryPricingRows: z.array(
    z.object({ metric: z.string(), unit: z.string(), priceUsd: z.string() }),
  ),
});

const apiResponseSchema = z.object({ data: z.array(apiModelSchema).min(1) });
const catalogResponseSchema = z.object({
  data: z.object({ models: z.array(catalogModelSchema).min(1) }),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type CatalogModel = z.infer<typeof catalogModelSchema>;

function capabilityModalities(
  capabilities: readonly string[],
  direction: "input" | "output",
): string[] {
  const suffix = `_${direction}`;

  return capabilities
    .filter((capability) => capability.endsWith(suffix))
    .map((capability) => capability.slice(0, -suffix.length))
    .map((modality) => (modality === "document" ? "file" : modality));
}

function modelModalities(
  details: CatalogModel,
): NonNullable<ModelRecord["modalities"]> {
  const outputs = capabilityModalities(details.capabilities, "output");

  return compactObject({
    input: filterModalities([
      ...capabilityModalities(details.capabilities, "input"),
      ...details.modalities.filter((modality) => !outputs.includes(modality)),
      ...details.primaryPricingRows
        .filter(({ metric }) => metric.startsWith("INPUT_"))
        .map(({ metric }) => metric.slice("INPUT_".length)),
    ]),
    output: filterModalities(outputs),
  });
}

function pricePerMillionTokens(
  details: CatalogModel,
  metric: string,
): number | undefined {
  const row = details.primaryPricingRows.find(
    (entry) => entry.metric === metric && entry.unit === "PER_1M_TOKENS",
  );

  return row && new Decimal(row.priceUsd).toNumber();
}

function isPositivePrice(value: string | undefined): boolean {
  return value !== undefined && new Decimal(value).gt(0);
}

function tokenPricing(
  { pricing }: ApiModel,
  details: CatalogModel,
): ModelRecord["pricing"] {
  const isBilledPerRequestOnly =
    isPositivePrice(pricing.request) &&
    !isPositivePrice(pricing.prompt) &&
    !isPositivePrice(pricing.completion);

  if (
    isBilledPerRequestOnly ||
    details.capabilities.includes("customer_api_key_required")
  ) {
    return undefined;
  }

  return compactObject({
    input: pricePerMillion(pricing.prompt),
    output:
      pricePerMillion(pricing.completion) ??
      pricePerMillionTokens(details, "OUTPUT_IMAGE"),
    reasoning: pricePerMillion(pricing.internal_reasoning),
    cache_read: pricePerMillion(pricing.input_cache_read),
    cache_write: pricePerMillion(pricing.input_cache_write),
    input_audio: pricePerMillion(pricing.audio),
    output_audio: pricePerMillionTokens(details, "OUTPUT_AUDIO"),
  });
}

export const llmtrProvider: ProviderDefinition = {
  name: "llmtr",
  outputDirectory: "data/providers/llmtr/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://llmtr.com/v1/models", {
      schema: apiResponseSchema,
      label: "LLMTR API error",
    });

    progress?.tick(`llmtr.com/v1/models (${response.data.length})`, true);

    const catalog = await fetchJson(
      "https://llmtr.com/api/models/catalog?sort=newest&locale=en",
      { schema: catalogResponseSchema, label: "LLMTR catalog API error" },
    );
    const detailsById = new Map(
      catalog.data.models.map((details) => [details.canonicalId, details]),
    );

    progress?.tick(
      `llmtr.com/api/models/catalog (${catalog.data.models.length})`,
      true,
    );

    return response.data.flatMap((model) => {
      const details = detailsById.get(model.id);

      if (!details) {
        throw new Error(`LLMTR catalog is missing ${model.id}`);
      }

      if (details.isClosed) {
        return [];
      }

      const modalities = modelModalities(details);
      const isReasoningModel = details.capabilities.some(
        (capability) =>
          capability === "thinking" || capability.startsWith("reasoning_"),
      );
      const hasParameter = (...names: string[]) =>
        model.supported_parameters.length > 0
          ? hasAnyString(model.supported_parameters, ...names)
          : undefined;

      return compactObject({
        id: model.id,
        name: details.name,
        features: compactObject({
          attachment: hasAttachmentSupport(modalities.input),
          reasoning: isReasoningModel || undefined,
          tool_call: hasParameter("tools"),
          structured_output:
            hasParameter("structured_outputs", "response_format") ??
            (hasAnyString(
              details.capabilities,
              "structured_outputs",
              "json_mode",
            ) ||
              undefined),
          temperature:
            hasParameter("temperature") ??
            (details.capabilities.includes("temperature_unsupported")
              ? false
              : undefined),
        }),
        pricing: tokenPricing(model, details),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(details.maxOutputTokens),
        }),
        modalities,
      });
    });
  },
};
