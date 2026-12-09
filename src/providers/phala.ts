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
  }),
  supported_parameters: z.array(z.string()).nullish(),
  supported_features: z.array(z.string()).nullish(),
  hugging_face_id: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const phalaProvider: ProviderDefinition = {
  name: "phala",
  outputDirectory: "data/providers/phala/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://inference.phala.com/v1/models", {
      schema: responseSchema,
      label: "Phala API error",
    });

    progress?.tick(
      `inference.phala.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const parameters = model.supported_parameters;
      const features = model.supported_features;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.hugging_face_id ? true : undefined,
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning: hasAnyString(features, "reasoning"),
          tool_call: hasAnyString(features, "tools"),
          structured_output: hasAnyString(
            features,
            "structured_outputs",
            "json_mode",
          ),
          temperature: hasAnyString(parameters, "temperature"),
        },
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
          cache_write: pricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_length),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
