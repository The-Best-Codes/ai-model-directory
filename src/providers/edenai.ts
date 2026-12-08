import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiEndpointSchema = z.object({
  id: z.string(),
  created: z.number().optional(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  open_weights: z.boolean().nullish(),
  knowledge_cutoff: z.string().nullish(),
  capabilities: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
      supports_reasoning: z.boolean().optional(),
      supports_function_calling: z.boolean().optional(),
      supports_response_schema: z.boolean().optional(),
    })
    .nullish(),
  pricing: z
    .object({
      input_cost_per_token: z.number().optional(),
      output_cost_per_token: z.number().optional(),
      output_cost_per_reasoning_token: z.number().optional(),
      cache_read_input_token_cost: z.number().optional(),
      cache_creation_input_token_cost: z.number().optional(),
      input_cost_per_audio_token: z.number().optional(),
      output_cost_per_audio_token: z.number().optional(),
    })
    .nullish(),
});

const apiModelSchema = z.object({
  alias_of: z.string().nullish(),
  endpoints: z.array(apiEndpointSchema).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function uniqueEndpoints(models: z.infer<typeof apiModelSchema>[]) {
  const endpoints = new Map<string, z.infer<typeof apiEndpointSchema>>();
  const ordered = [
    ...models.filter((model) => !model.alias_of),
    ...models.filter((model) => model.alias_of),
  ];

  for (const model of ordered) {
    for (const endpoint of model.endpoints ?? []) {
      if (!endpoints.has(endpoint.id)) {
        endpoints.set(endpoint.id, endpoint);
      }
    }
  }

  return [...endpoints.values()];
}

export const edenaiProvider: ProviderDefinition = {
  name: "edenai",
  outputDirectory: "data/providers/edenai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.edenai.run/v3/models", {
      schema: responseSchema,
      label: "Eden AI API error",
    });

    const endpoints = uniqueEndpoints(response.data);

    progress?.tick(`api.edenai.run/v3/models (${endpoints.length})`, true);

    return endpoints.map((model) => {
      const capabilities = model.capabilities;
      const pricing = model.pricing;

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff, {
          rejectEpoch: true,
        }),
        open_weights: model.open_weights ?? undefined,
        features: compactObject({
          attachment: hasAttachmentSource(capabilities?.input_modalities),
          reasoning: capabilities?.supports_reasoning,
          tool_call: capabilities?.supports_function_calling,
          structured_output: capabilities?.supports_response_schema,
        }),
        pricing: compactObject({
          input: pricePerMillion(pricing?.input_cost_per_token),
          output: pricePerMillion(pricing?.output_cost_per_token),
          reasoning: pricePerMillion(pricing?.output_cost_per_reasoning_token),
          cache_read: pricePerMillion(pricing?.cache_read_input_token_cost),
          cache_write: pricePerMillion(
            pricing?.cache_creation_input_token_cost,
          ),
          input_audio: pricePerMillion(pricing?.input_cost_per_audio_token),
          output_audio: pricePerMillion(pricing?.output_cost_per_audio_token),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(capabilities?.input_modalities),
          output: filterModalities(capabilities?.output_modalities),
        }),
      });
    });
  },
};
