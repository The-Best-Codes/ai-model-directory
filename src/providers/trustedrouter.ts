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
  name: z.string(),
  created: z.number(),
  context_length: z.number().nullable(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  pricing: z.object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
  }),
  top_provider: z.object({
    context_length: z.number().nullable(),
    max_completion_tokens: z.number().nullable(),
  }),
  supported_parameters: z.array(z.string()).nullable().optional(),
  reasoning: z.object({}).passthrough().nullable().optional(),
  trustedrouter: z.object({
    open_weights: z.boolean(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const trustedrouterProvider: ProviderDefinition = {
  name: "trustedrouter",
  outputDirectory: "data/providers/trustedrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.trustedrouter.com/v1/models",
      {
        schema: responseSchema,
        label: "TrustedRouter API error",
      },
    );

    progress?.tick(
      `api.trustedrouter.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(model.architecture.output_modalities);
      const parameters = model.supported_parameters ?? [];
      const hasParameters = parameters.length > 0;

      return compactObject({
        id: model.id,
        name: model.name.replace(/[\t\r\n]/g, ""),
        open_weights: model.trustedrouter.open_weights,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture.input_modalities),
          reasoning:
            model.reasoning != null ||
            (hasParameters
              ? hasAnyString(
                  parameters,
                  "reasoning",
                  "reasoning_effort",
                  "include_reasoning",
                )
              : undefined),
          tool_call: hasParameters
            ? hasAnyString(parameters, "tools", "tool_choice")
            : undefined,
          structured_output: hasParameters
            ? hasAnyString(parameters, "structured_outputs", "response_format")
            : undefined,
          temperature: hasParameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.context_length ?? model.top_provider.context_length,
          ),
          output: integerGreaterThanZero(
            model.top_provider.max_completion_tokens,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
