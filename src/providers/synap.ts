import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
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
  created: z.number().nullish(),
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

    progress?.tick(`synap402.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const inputModalities = model.architecture?.input_modalities;
      const parameters = model.supported_parameters;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSource(inputModalities) ?? false,
          reasoning:
            model.reasoning_mandatory === true ||
            hasAnyString(
              parameters,
              "reasoning",
              "reasoning_effort",
              "include_reasoning",
            ),
          tool_call: hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(
            parameters,
            "structured_outputs",
            "response_format",
          ),
          temperature: hasAnyString(parameters, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.prompt_per_million),
          output: nonNegativeNumber(model.pricing?.completion_per_million),
          cache_read: nonNegativeNumber(
            model.pricing?.cached_prompt_per_million,
          ),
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
          output: filterModalities(model.architecture?.output_modalities),
        }),
      });
    });
  },
};
