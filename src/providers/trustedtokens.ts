import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokensPerMillion = new Decimal(1_000_000);

const providerSchema = z.object({
  pricing: z.object({
    input: z.number().nullish(),
    output: z.number().nullish(),
    cache_read: z.number().nullish(),
  }),
  max_total_tokens: z.number().nullish(),
});

const apiModelSchema = z.object({
  name: z.string(),
  short_name: z.string().nullish(),
  mode: z.string(),
  providers: z.array(providerSchema),
  default_provider_index: z.number(),
  hugging_face_id: z.string().nullish(),
  model_parameters: z.array(z.string()).nullish(),
  max_output_tokens: z.number().nullish(),
  supports_function_calling: z.boolean().nullish(),
  supports_reasoning: z.boolean().nullish(),
  supports_vision: z.boolean().nullish(),
  supports_response_schema: z.boolean().nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

function perMillion(value: number | null | undefined) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).mul(tokensPerMillion).toNumber();
}

export const trustedtokensProvider: ProviderDefinition = {
  name: "trustedtokens",
  outputDirectory: "data/providers/trustedtokens/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://trustedtokens.eu/api/public/models",
      { schema: responseSchema, label: "TrustedTokens API error" },
    );

    progress?.tick(
      `trustedtokens.eu/api/public/models (${response.models.length})`,
      true,
    );

    return response.models.map((model) => {
      const chat = model.mode === "chat";
      const provider =
        model.providers[model.default_provider_index] ?? model.providers[0];

      return compactObject({
        id: model.name,
        name: model.short_name ?? model.name,
        open_weights: model.hugging_face_id ? true : undefined,
        features: chat
          ? {
              attachment: model.supports_vision ?? false,
              reasoning: model.supports_reasoning ?? false,
              tool_call: model.supports_function_calling ?? false,
              structured_output: model.supports_response_schema ?? false,
              temperature: hasAnyString(model.model_parameters, "temperature"),
            }
          : undefined,
        pricing: provider
          ? compactObject({
              input: perMillion(provider.pricing.input),
              output: perMillion(provider.pricing.output),
              cache_read: perMillion(provider.pricing.cache_read),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(provider?.max_total_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: chat
          ? {
              input: model.supports_vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : undefined,
      });
    });
  },
};
