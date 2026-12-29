import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const routingRoutes = new Set(["router", "alias"]);

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  route: z.string().nullish(),
  available: z.boolean().nullish(),
  context_length: z.number().nullish(),
  reasoning_mandatory: z.boolean().nullish(),
  top_provider: z
    .object({
      context_length: z.number().nullish(),
      max_completion_tokens: z.number().nullish(),
    })
    .nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
  pricing: z
    .object({
      prompt_per_million: z.number().nullish(),
      completion_per_million: z.number().nullish(),
      cached_prompt_per_million: z.number().nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function outputLimit(model: ApiModel, context: number | undefined) {
  const output = integerGreaterThanZero(
    model.top_provider?.max_completion_tokens,
  );

  return output !== undefined && context !== undefined && output >= context
    ? undefined
    : output;
}

function isConcreteModel(model: ApiModel) {
  return model.available !== false && !routingRoutes.has(model.route ?? "");
}

export const synapProvider: ProviderDefinition = {
  name: "synap",
  outputDirectory: "data/providers/synap/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://synap402.com/v1/models", {
      schema: responseSchema,
      label: "Synap API error",
    });

    const models = response.data.filter(isConcreteModel);

    if (models.length === 0) {
      throw new Error("Synap API returned no available models");
    }

    progress?.tick(`synap402.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const inputModalities = model.architecture?.input_modalities;
      const parameters = model.supported_parameters?.length
        ? model.supported_parameters
        : undefined;
      const context = integerGreaterThanZero(
        model.top_provider?.context_length ?? model.context_length,
      );

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities),
          reasoning:
            model.reasoning_mandatory === true ||
            (parameters &&
              hasAnyString(
                parameters,
                "reasoning",
                "reasoning_effort",
                "include_reasoning",
              )),
          tool_call:
            parameters && hasAnyString(parameters, "tools", "tool_choice"),
          structured_output:
            parameters &&
            hasAnyString(parameters, "structured_outputs", "response_format"),
          temperature: parameters && hasAnyString(parameters, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.prompt_per_million),
          output: nonNegativeNumber(model.pricing?.completion_per_million),
          cache_read: nonNegativeNumber(
            model.pricing?.cached_prompt_per_million,
          ),
        }),
        limit: compactObject({
          context,
          output: outputLimit(model, context),
        }),
        modalities: compactObject({
          input: filterModalities(inputModalities),
          output: filterModalities(model.architecture?.output_modalities),
        }),
      });
    });
  },
};
