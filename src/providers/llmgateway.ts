import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = 0.9;

const mediaJobOutput = 1;

const outputModalityNames: Record<string, string> = {
  transcription: "text",
  ocr: "text",
};

const apiProviderSchema = z.object({
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  document: z.boolean().optional(),
  context_length: z.number().nullish(),
  max_output: z.number().nullish(),
  supported_parameters: z.array(z.string()).optional(),
  deactivated_at: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number().nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish().optional(),
      output_modalities: z.array(z.string()).nullish().optional(),
    })
    .optional(),
  providers: z.array(apiProviderSchema).optional(),
  pricing: z
    .object({
      prompt: z.string().nullish(),
      completion: z.string().nullish(),
      input_cache_read: z.string().nullish().optional(),
      input_cache_write: z.string().nullish().optional(),
      input_audio: z.string().nullish(),
      output_audio: z.string().nullish(),
      discount: z.string().nullish(),
    })
    .optional(),
  context_length: z.number().nullish().optional(),
  structured_outputs: z.boolean().optional(),
  free: z.boolean().optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiProvider = z.infer<typeof apiProviderSchema>;
type ApiModel = z.infer<typeof apiModelSchema>;

function activeProviders(model: ApiModel) {
  return (model.providers ?? []).filter(
    ({ deactivated_at }) =>
      deactivated_at === undefined || Date.parse(deactivated_at) > Date.now(),
  );
}

function parsePricing({ pricing, free }: ApiModel) {
  const multiplier = new Decimal(1).minus(pricing?.discount ?? 0);
  const price = (value: string | null | undefined) => {
    const perMillion = pricePerMillion(value);

    return perMillion ? multiplier.mul(perMillion).toNumber() : undefined;
  };
  const unpriced = free ? 0 : undefined;

  return compactObject({
    input: price(pricing?.prompt) ?? unpriced,
    output: price(pricing?.completion) ?? unpriced,
    cache_read: price(pricing?.input_cache_read),
    cache_write: price(pricing?.input_cache_write),
    input_audio: price(pricing?.input_audio),
    output_audio: price(pricing?.output_audio),
  });
}

function declaredOutputLimit({ context_length, max_output }: ApiProvider) {
  const context = integerGreaterThanZero(context_length);
  const output = integerGreaterThanZero(max_output);

  if (output === undefined || output === mediaJobOutput) {
    return undefined;
  }

  if (context === undefined) {
    return output;
  }

  return new Decimal(output)
    .div(context)
    .toDecimalPlaces(3)
    .gte(placeholderOutputShare)
    ? undefined
    : output;
}

function largestOutputLimit(providers: ApiProvider[]) {
  return integerGreaterThanZero(
    Math.max(
      0,
      ...providers.map((provider) => declaredOutputLimit(provider) ?? 0),
    ),
  );
}

function supportsTemperature(providers: ApiProvider[]) {
  const declared = providers.flatMap((provider) =>
    provider.supported_parameters?.length
      ? [provider.supported_parameters]
      : [],
  );

  if (declared.some((parameters) => parameters.includes("temperature"))) {
    return true;
  }

  return declared.length > 0 && declared.length === providers.length
    ? false
    : undefined;
}

export const llmgatewayProvider: ProviderDefinition = {
  name: "llmgateway",
  outputDirectory: "data/providers/llmgateway/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.llmgateway.io/v1/models", {
      schema: responseSchema,
      label: "LLM Gateway API error",
    });

    progress?.tick(
      `api.llmgateway.io/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const providers = activeProviders(model);
      const outputModalities = model.architecture?.output_modalities;
      const input = filterModalities([
        ...(model.architecture?.input_modalities ?? []),
        ...(outputModalities?.includes("transcription") ? ["audio"] : []),
        ...(providers.some((provider) => provider.document) ? ["file"] : []),
      ]);
      const output = filterModalities(
        outputModalities?.map(
          (modality) => outputModalityNames[modality] ?? modality,
        ),
      );

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: providers.some((provider) => provider.reasoning),
          tool_call: providers.some((provider) => provider.tools),
          structured_output: model.structured_outputs,
          temperature: supportsTemperature(providers),
        }),
        pricing: parsePricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: largestOutputLimit(providers),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
