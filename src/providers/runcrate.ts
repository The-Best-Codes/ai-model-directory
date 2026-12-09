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
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_output_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
    input: z.number().nullish(),
  }),
  supported_sampling_parameters: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const runcrateProvider: ProviderDefinition = {
  name: "runcrate",
  outputDirectory: "data/providers/runcrate/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.runcrate.ai/v1/models", {
      schema: responseSchema,
      label: "Runcrate API error",
    });

    progress?.tick(`api.runcrate.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const features = model.supported_features;
      const outputModalities = filterModalities(model.output_modalities);
      const textOutput = outputModalities?.includes("text") ?? false;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: textOutput
          ? {
              attachment: hasAttachmentSource(model.input_modalities) ?? false,
              reasoning: hasAnyString(features, "reasoning"),
              tool_call: hasAnyString(features, "tools"),
              structured_output: hasAnyString(
                features,
                "structured_outputs",
                "json_mode",
              ),
              temperature: hasAnyString(
                model.supported_sampling_parameters,
                "temperature",
              ),
            }
          : undefined,
        pricing:
          typeof model.pricing.input === "number"
            ? compactObject({
                input: pricePerMillion(model.pricing.prompt),
                output: textOutput
                  ? pricePerMillion(model.pricing.completion)
                  : undefined,
                cache_read: textOutput
                  ? pricePerMillion(model.pricing.input_cache_read)
                  : undefined,
                cache_write: textOutput
                  ? pricePerMillion(model.pricing.input_cache_write)
                  : undefined,
              })
            : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_length),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: outputModalities,
        }),
      });
    });
  },
};
