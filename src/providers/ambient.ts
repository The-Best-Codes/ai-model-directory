import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  pricePerMillion,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = new Decimal("0.9");

const apiPriceSchema = z.object({
  input: z.number().nullish(),
  output: z.number().nullish(),
  input_cache_read: z.string().nullish(),
  input_cache_write: z.string().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  pricing: apiPriceSchema.nullish(),
  supported_features: z.array(z.string()).nullish(),
  supported_sampling_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const controlCharacterPattern = /[\u0000-\u001f\u007f]/g;

function sanitizeName(value: string | null | undefined): string | undefined {
  if (!value) return undefined;

  const sanitized = value.replace(controlCharacterPattern, "").trim();
  return sanitized.length > 0 ? sanitized : undefined;
}

function outputLimit(
  context: number | undefined,
  output: number | undefined,
): number | undefined {
  if (context === undefined || output === undefined) return output;

  return new Decimal(context).mul(placeholderOutputShare).floor().lte(output)
    ? undefined
    : output;
}

function supports(
  values: readonly string[] | null | undefined,
  expected: string,
): boolean | undefined {
  return values?.length ? hasAnyString(values, expected) : undefined;
}

export const ambientProvider: ProviderDefinition = {
  name: "ambient",
  outputDirectory: "data/providers/ambient/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.ambient.xyz/v1/models", {
      schema: responseSchema,
      label: "Ambient API error",
    });

    progress?.tick(`api.ambient.xyz/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const inputModalities = filterModalities(model.input_modalities);
      const outputModalities = filterModalities(model.output_modalities);
      const features = model.supported_features;
      const pricing = model.pricing;
      const context = integerGreaterThanZero(model.context_length);

      return compactObject({
        id: model.id,
        name: sanitizeName(model.name) ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment:
            inputModalities?.some((modality: string) => modality !== "text") ??
            undefined,
          reasoning: supports(features, "reasoning"),
          structured_output: supports(features, "structured_outputs"),
          tool_call: supports(features, "tools"),
          temperature: supports(
            model.supported_sampling_parameters,
            "temperature",
          ),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(pricing?.input),
          output: nonNegativeNumber(pricing?.output),
          cache_read: pricePerMillion(pricing?.input_cache_read),
          cache_write: pricePerMillion(pricing?.input_cache_write) || undefined,
        }),
        limit: compactObject({
          context,
          output: outputLimit(
            context,
            integerGreaterThanZero(model.max_output_length),
          ),
        }),
        modalities: compactObject({
          input: inputModalities,
          output: outputModalities,
        }),
      });
    });
  },
};
