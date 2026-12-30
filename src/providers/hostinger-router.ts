import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const dollarsPerCredit = new Decimal("0.01");
const creditsPerTokenToDollarsPerMillion = dollarsPerCredit.mul(1_000_000);
const textGenerationEndpoints = [
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/messages",
];

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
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

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function pricePerMillionTokens(value: string | null | undefined) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value).mul(creditsPerTokenToDollarsPerMillion);

  return price.isFinite() && price.gte(0) ? price.toNumber() : undefined;
}

function tokenPricing(pricing: ApiModel["pricing"]) {
  const input = pricePerMillionTokens(pricing.prompt);
  const output = pricePerMillionTokens(pricing.completion);

  if (!input && !output) {
    return undefined;
  }

  return compactObject({
    input,
    output,
    cache_read: pricePerMillionTokens(pricing.input_cache_read),
    cache_write: pricePerMillionTokens(pricing.input_cache_write),
  });
}

function parameterFeatures(model: ApiModel) {
  const parameters = model.supported_parameters;
  const endpoints = model.supported_endpoints;

  if (
    !parameters?.length ||
    (endpoints && !hasAnyString(endpoints, ...textGenerationEndpoints))
  ) {
    return {};
  }

  return compactObject({
    reasoning:
      hasAnyString(
        parameters,
        "reasoning",
        "reasoning_effort",
        "include_reasoning",
      ) || undefined,
    tool_call: hasAnyString(parameters, "tools", "tool_choice"),
    structured_output: hasAnyString(
      parameters,
      "structured_outputs",
      "response_format",
    ),
    temperature: hasAnyString(parameters, "temperature"),
  });
}

function tokenLimits(model: ApiModel) {
  const context = integerGreaterThanZero(model.context_length);
  const input = integerGreaterThanZero(model.max_input_tokens);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const placeholderOutputFloor = new Decimal(context ?? Infinity).mul(0.9);

  return compactObject({
    context,
    input: context && input && input > context ? undefined : input,
    output: output && placeholderOutputFloor.lte(output) ? undefined : output,
  });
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
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities),
          ...parameterFeatures(model),
        }),
        pricing: tokenPricing(model.pricing),
        limit: tokenLimits(model),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
