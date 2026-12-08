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
  name: z.string().optional(),
  created: z.number().optional(),
  context_length: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullable().optional(),
      output_modalities: z.array(z.string()).nullable().optional(),
    })
    .optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
    })
    .optional(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema),
  success: z.boolean(),
});

export const orcarouterProvider: ProviderDefinition = {
  name: "orcarouter",
  outputDirectory: "data/providers/orcarouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.orcarouter.ai/v1/models", {
      schema: responseSchema,
      label: "OrcaRouter API error",
    });

    progress?.tick(
      `api.orcarouter.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = filterModalities(
        model.architecture?.input_modalities ?? null,
      );
      const output = filterModalities(
        model.architecture?.output_modalities ?? null,
      );
      const parameters =
        model.supported_parameters && model.supported_parameters.length > 0
          ? model.supported_parameters
          : undefined;

      return compactObject({
        id: model.id,
        name: model.name,
        features: compactObject({
          attachment: hasAttachmentSource(
            model.architecture?.input_modalities ?? null,
          ),
          reasoning: parameters
            ? hasAnyString(
                parameters,
                "reasoning",
                "reasoning_effort",
                "include_reasoning",
                "enable_thinking",
                "thinking",
                "thinking_budget",
              )
            : undefined,
          tool_call: parameters
            ? hasAnyString(parameters, "tools", "tool_choice")
            : undefined,
          structured_output: parameters
            ? hasAnyString(parameters, "structured_outputs", "response_format")
            : undefined,
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.prompt),
          output: pricePerMillion(model.pricing?.completion),
          cache_read: pricePerMillion(model.pricing?.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
