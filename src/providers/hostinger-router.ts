import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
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
import type { ProviderDefinition } from "./types.ts";

const tokensPerPriceUnit = new Decimal(10_000);

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: z.object({
    prompt: priceSchema,
    completion: priceSchema,
    input_cache_read: priceSchema,
    input_cache_write: priceSchema,
  }),
  supported_parameters: z.array(z.string()).nullish(),
  supported_endpoints: z.array(z.string()).nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function pricePerMillionTokens(value: string | null | undefined) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value).mul(tokensPerPriceUnit);

  return price.isFinite() && price.gte(0) ? price.toNumber() : undefined;
}

export const hostingerRouterProvider: ProviderDefinition = {
  name: "hostinger-router",
  outputDirectory: "data/providers/hostinger-router/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://router.hostinger.com/v1/models", {
      schema: responseSchema,
      label: "Hostinger Router API error",
    });

    progress?.tick(
      `router.hostinger.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const parameters = model.supported_parameters;
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: {
          attachment: hasAttachmentSource(inputModalities) ?? false,
          reasoning: hasAnyString(
            parameters,
            "reasoning",
            "reasoning_effort",
            "include_reasoning",
          ),
          tool_call: hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(
            parameters,
            "structured_outputs",
            "response_format",
          ),
          temperature: hasAnyString(parameters, "temperature"),
        },
        pricing: compactObject({
          input: pricePerMillionTokens(model.pricing.prompt),
          output: pricePerMillionTokens(model.pricing.completion),
          cache_read: pricePerMillionTokens(model.pricing.input_cache_read),
          cache_write: pricePerMillionTokens(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
