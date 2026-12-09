import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  status: z.string(),
  capabilities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).nullish(),
    output_modalities: z.array(z.string()).nullish(),
  }),
  top_provider: z
    .object({
      context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const dothooshProvider: ProviderDefinition = {
  name: "dothoosh",
  outputDirectory: "data/providers/dothoosh/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://gateway.dothoosh.com/v1/models", {
      schema: responseSchema,
      label: "DotHoosh API error",
    });

    const models = response.data.filter((model) => model.status === "active");

    progress?.tick(`gateway.dothoosh.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const parameters = model.supported_parameters;
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: {
          attachment: hasAttachmentSource(inputModalities) ?? false,
          reasoning: hasAnyString(model.capabilities, "reasoning"),
          tool_call: hasAnyString(model.capabilities, "tools"),
          structured_output: hasAnyString(
            model.capabilities,
            "structured-output",
          ),
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        },
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
          cache_write: pricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.top_provider?.context_length ?? model.context_length,
          ),
          output: integerGreaterThanZero(
            model.top_provider?.max_completion_tokens,
          ),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
