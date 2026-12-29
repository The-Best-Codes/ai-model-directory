import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const providerSchema = z.object({
  pricing: z
    .object({
      input: z.number().nullish(),
      output: z.number().nullish(),
      cache_read: z.number().nullish(),
    })
    .nullish(),
  max_total_tokens: z.number().nullish(),
});

const apiModelSchema = z.object({
  name: z.string(),
  short_name: z.string().nullish(),
  mode: z.string(),
  capabilities: z.array(z.string()).nullish(),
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

const responseSchema = z.object({ models: z.array(apiModelSchema).min(1) });

export const trustedtokensProvider: ProviderDefinition = {
  name: "trustedtokens",
  outputDirectory: "data/providers/trustedtokens/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://trustedtokens.eu/api/public/models",
      { schema: responseSchema, label: "TrustedTokens API error" },
    );

    progress?.tick(
      `trustedtokens.eu/api/public/models (${response.models.length})`,
      true,
    );

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");

    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);

    const usdPerMillion = (value: number | null | undefined) =>
      convertCurrencyAmount(pricePerMillion(value), eurToUsd);

    return response.models.map((model) => {
      const chat = model.mode === "chat";
      const decision = hasAnyString(model.capabilities, "decisions");
      const provider =
        model.providers[model.default_provider_index] ?? model.providers[0];

      return compactObject({
        id: model.name,
        name: model.short_name ?? model.name,
        open_weights: model.hugging_face_id ? true : undefined,
        features: chat
          ? compactObject({
              attachment: model.supports_vision ?? undefined,
              reasoning: model.supports_reasoning ?? undefined,
              tool_call: model.supports_function_calling ?? undefined,
              structured_output: model.supports_response_schema ?? undefined,
              temperature: model.model_parameters?.length
                ? hasAnyString(model.model_parameters, "temperature")
                : undefined,
            })
          : undefined,
        pricing: provider?.pricing
          ? compactObject({
              input: usdPerMillion(provider.pricing.input),
              output: decision
                ? undefined
                : usdPerMillion(provider.pricing.output),
              cache_read: usdPerMillion(provider.pricing.cache_read),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(provider?.max_total_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: chat
          ? compactObject({
              input: model.supports_vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: decision ? undefined : ["text" as const],
            })
          : undefined,
      });
    });
  },
};
