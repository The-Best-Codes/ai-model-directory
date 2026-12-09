import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: z.object({
    input: priceSchema,
    output: priceSchema,
    cached_input: priceSchema,
  }),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  capabilities: z.object({
    reasoning: z.boolean().nullish(),
    tools: z.boolean().nullish(),
    structured_outputs: z.boolean().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const abliteratedllmProvider: ProviderDefinition = {
  name: "abliteratedllm",
  outputDirectory: "data/providers/abliteratedllm/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.abliteratedllm.dev/v1/models",
      { schema: responseSchema, label: "AbliteratedLLM API error" },
    );

    progress?.tick(
      `api.abliteratedllm.dev/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning: model.capabilities.reasoning ?? undefined,
          tool_call: model.capabilities.tools ?? undefined,
          structured_output: model.capabilities.structured_outputs ?? undefined,
        }),
        pricing: compactObject({
          input: price(model.pricing.input),
          output: price(model.pricing.output),
          cache_read: price(model.pricing.cached_input),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      }),
    );
  },
};
