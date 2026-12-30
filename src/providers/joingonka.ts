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
  context_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
  }),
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
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

export const joingonkaProvider: ProviderDefinition = {
  name: "joingonka",
  outputDirectory: "data/providers/joingonka/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://gate.joingonka.ai/v1/models", {
      schema: responseSchema,
      label: "JoinGonka API error",
    });

    progress?.tick(
      `gate.joingonka.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const parameters = model.supported_parameters;
      const inputModalities = model.architecture.input_modalities;

      return compactObject({
        id: model.id,
        name: model.id,
        features: {
          attachment: hasAttachmentSource(inputModalities) ?? false,
          tool_call: hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(parameters, "response_format"),
          temperature: hasAnyString(parameters, "temperature"),
        },
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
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
