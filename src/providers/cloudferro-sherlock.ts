import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  endpoint: z.string(),
  hugging_face_id: z.string().nullish(),
  deprecation_date: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
  }),
  reasoning: z.object({ supported: z.boolean() }).nullish(),
  capabilities: z.object({
    tools: z.boolean().nullish(),
    structured_outputs: z.boolean().nullish(),
  }),
  supported_parameters: z.array(z.string()).nullish(),
  pricing: z.object({
    input: z.string().nullish(),
    output: z.string().nullish(),
    cached_input: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

export const cloudferroSherlockProvider: ProviderDefinition = {
  name: "cloudferro-sherlock",
  outputDirectory: "data/providers/cloudferro-sherlock/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://api-sherlock.cloudferro.com/models",
      { schema: responseSchema, label: "CloudFerro Sherlock API error" },
    );

    progress?.tick(
      `api-sherlock.cloudferro.com/models (${response.data.length})`,
      true,
    );

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");

    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);

    const priceInUsd = (price: string | null | undefined) =>
      convertCurrencyAmount(pricePerMillion(price), eurToUsd);

    const now = new Date();
    const servedModels = response.data.filter(
      (model) =>
        !(model.deprecation_date && new Date(model.deprecation_date) < now),
    );

    return servedModels.map((model) => {
      const chat = model.endpoint.endsWith("/chat/completions");
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: chat
          ? {
              attachment: hasAttachmentSource(inputModalities) ?? false,
              reasoning: model.reasoning?.supported ?? false,
              tool_call: model.capabilities.tools ?? false,
              structured_output: model.capabilities.structured_outputs ?? false,
              ...(model.supported_parameters?.includes("temperature")
                ? { temperature: true }
                : {}),
            }
          : undefined,
        pricing: compactObject({
          input: priceInUsd(model.pricing.input),
          output: priceInUsd(model.pricing.output),
          cache_read: priceInUsd(model.pricing.cached_input),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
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
