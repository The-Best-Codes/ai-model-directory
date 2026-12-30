import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  display_name: z.string().nullish(),
  description: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  input_token_rate: z.string().nullish(),
  output_token_rate: z.string().nullish(),
  cached_input_token_rate: z.string().nullish(),
  text_input_rate: z.string().nullish(),
  image_output_rate: z.string().nullish(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  thinking: z.boolean().nullish(),
  tools: z.boolean().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

const centsPerDollar = 100;
const variablePriceRouterPattern = /^route-llm(-|$)/;
const transcriptionPattern = /transcribe|whisper/;

function pricePerMillionFromCents(value: string | null | undefined) {
  const cents = pricePerMillion(value);

  return cents === undefined
    ? undefined
    : new Decimal(cents).div(centsPerDollar).toNumber();
}

function buildPricing(model: ApiModel): ModelRecord["pricing"] {
  if (variablePriceRouterPattern.test(model.id)) {
    return undefined;
  }

  if (model.text_input_rate) {
    return compactObject({
      input: pricePerMillionFromCents(model.text_input_rate),
      output: pricePerMillionFromCents(model.image_output_rate),
    });
  }

  const output = pricePerMillion(model.output_token_rate);
  const isBilledPerSecond = transcriptionPattern.test(model.id) && output === 0;

  if (isBilledPerSecond) {
    return undefined;
  }

  return compactObject({
    input: pricePerMillion(model.input_token_rate),
    output,
    cache_read: pricePerMillion(model.cached_input_token_rate),
  });
}

export const abacusProvider: ProviderDefinition = {
  name: "abacus",
  outputDirectory: "data/providers/abacus/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://routellm.abacus.ai/v1/models", {
      schema: responseSchema,
      headers: withBearerToken(process.env.ABACUS_API_KEY),
      label: "Abacus API error",
    });

    progress?.tick(
      `routellm.abacus.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const isTranscription = transcriptionPattern.test(model.id);
      const inputModalities = isTranscription
        ? ["audio"]
        : model.input_modalities;

      return compactObject({
        id: model.id,
        name: model.display_name || model.name || model.id,
        open_weights:
          /\bopen-weights?\b/i.test(model.description ?? "") || undefined,
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities),
          reasoning: model.thinking || undefined,
          tool_call: (!isTranscription && model.tools) || undefined,
        }),
        pricing: buildPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
