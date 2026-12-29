import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const millicentsPerDollar = new Decimal(100_000);

const tokenBillingSchema = z.object({
  kind: z.literal("token_usage"),
  currency: z.literal("USD"),
  unit: z.literal("millicents_per_million_tokens"),
  rates: z.object({
    input: z.number(),
    cached_input: z.number(),
    cache_write: z.number(),
    output: z.number(),
  }),
});

const otherBillingSchema = z.object({
  kind: z.string().refine((kind) => kind !== "token_usage"),
  rates: z.undefined().optional(),
});

const billingSchema = z.union([tokenBillingSchema, otherBillingSchema]);

const apiModelSchema = z.object({
  billing: billingSchema.nullish(),
  context_length: z.number().optional(),
  id: z.string(),
  input_modalities: z.array(z.string()).optional(),
  max_output_length: z.number().optional(),
  name: z.string().optional(),
  output_modalities: z.array(z.string()).optional(),
  supported_operations: z.array(z.string()).optional(),
  supported_sampling_parameters: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function filterOutputModalities(
  values: readonly string[] | undefined,
): ModelModality[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }

  return filterModalities(
    values.map((value) =>
      value.trim().toLowerCase() === "svg" ? "image" : value,
    ),
  );
}

function dollarsPerMillion(millicents: number) {
  return new Decimal(millicents).div(millicentsPerDollar).toNumber();
}

function buildPricing(
  billing: z.infer<typeof billingSchema> | null | undefined,
): ModelRecord["pricing"] {
  if (!billing?.rates) {
    return undefined;
  }

  return {
    input: dollarsPerMillion(billing.rates.input),
    output: dollarsPerMillion(billing.rates.output),
    cache_read: dollarsPerMillion(billing.rates.cached_input),
    cache_write: dollarsPerMillion(billing.rates.cache_write),
  };
}

export const quiverProvider: ProviderDefinition = {
  name: "quiver",
  outputDirectory: "data/providers/quiver/models",
  async fetchModels(progress) {
    const apiKey = process.env.QUIVER_AI_API_KEY;

    if (!apiKey) {
      throw new Error("QUIVER_AI_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.quiver.ai/v1/models", {
      schema: responseSchema,
      headers: withBearerToken(apiKey),
      label: "Quiver API error",
    });

    progress?.tick(`api.quiver.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const input = filterModalities(model.input_modalities);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          tool_call:
            hasAnyString(model.supported_operations, "open_responses") ||
            undefined,
          temperature: model.supported_sampling_parameters
            ? hasAnyString(model.supported_sampling_parameters, "temperature")
            : undefined,
        }),
        pricing: buildPricing(model.billing),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_length),
        }),
        modalities: compactObject({
          input,
          output: filterOutputModalities(model.output_modalities),
        }),
      });
    });
  },
};
