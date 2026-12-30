import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  hugging_face_id: z.string().nullish(),
  deprecation_date: z.string().nullish(),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    image: z.string(),
    input_cache_read: z.string().nullish(),
  }),
  textPricing: z
    .object({
      currency: z.literal("USD"),
      unit: z.literal("million_tokens"),
      tiers: z.object({
        default: z.object({
          short: z.object({ cacheWrite: z.string().nullish() }),
        }),
      }),
    })
    .nullish(),
  supported_sampling_parameters: z.array(z.string()),
  supported_features: z.array(z.string()),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

const placeholderOutputShare = new Decimal("0.9");

function isDeprecated(model: ApiModel) {
  return (
    !!model.deprecation_date && Date.parse(model.deprecation_date) <= Date.now()
  );
}

function supports(values: string[], expected: string) {
  return values.length > 0 ? hasAnyString(values, expected) : undefined;
}

function buildPricing(model: ApiModel) {
  const cacheWrite = model.textPricing?.tiers.default.short.cacheWrite;
  const billedPerImage = new Decimal(model.pricing.image).greaterThan(0);

  return compactObject({
    input: pricePerMillion(model.pricing.prompt),
    output: billedPerImage
      ? undefined
      : pricePerMillion(model.pricing.completion),
    cache_read: pricePerMillion(model.pricing.input_cache_read),
    cache_write: cacheWrite ? new Decimal(cacheWrite).toNumber() : undefined,
  });
}

function buildLimit(model: ApiModel) {
  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(model.max_output_length);
  const isPlaceholderOutput =
    !hasAnyString(model.supported_sampling_parameters, "max_tokens") ||
    (context !== undefined &&
      output !== undefined &&
      placeholderOutputShare.mul(context).lessThanOrEqualTo(output));

  return compactObject({
    context,
    output: isPlaceholderOutput ? undefined : output,
  });
}

export const nearaiProvider: ProviderDefinition = {
  name: "nearai",
  outputDirectory: "data/providers/nearai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cloud-api.near.ai/v1/models", {
      schema: responseSchema,
      label: "NEAR AI Cloud API error",
    });

    progress?.tick(
      `cloud-api.near.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data
      .filter((model) => !isDeprecated(model))
      .map((model) =>
        compactObject({
          id: model.id,
          name: model.name ?? undefined,
          open_weights: model.hugging_face_id ? true : undefined,
          features: compactObject({
            attachment: hasAttachmentSource(model.input_modalities),
            reasoning: supports(model.supported_features, "reasoning"),
            tool_call: supports(model.supported_features, "tools"),
            structured_output: supports(
              model.supported_features,
              "structured_outputs",
            ),
            temperature: supports(
              model.supported_sampling_parameters,
              "temperature",
            ),
          }),
          pricing: buildPricing(model),
          limit: buildLimit(model),
          modalities: compactObject({
            input: filterModalities(model.input_modalities),
            output: filterModalities(model.output_modalities),
          }),
        }),
      );
  },
};
