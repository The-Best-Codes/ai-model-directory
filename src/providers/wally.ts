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
  name: z.string().nullish(),
  mode: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
  }),
  supported_features: z.array(z.string()).nullish(),
  supported_sampling_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

export const wallyProvider: ProviderDefinition = {
  name: "wally",
  outputDirectory: "data/providers/wally/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://inference.runanywhere.ai/v1/models",
      { schema: responseSchema, label: "Wally API error" },
    );

    progress?.tick(
      `inference.runanywhere.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const features = model.supported_features?.length
        ? model.supported_features
        : undefined;
      const sampling = model.supported_sampling_parameters?.length
        ? model.supported_sampling_parameters
        : undefined;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.hugging_face_id ? true : undefined,
        features:
          model.mode === "chat"
            ? compactObject({
                attachment: hasAttachmentSource(model.input_modalities),
                reasoning: features && hasAnyString(features, "reasoning"),
                tool_call: features && hasAnyString(features, "tools"),
                structured_output:
                  features && hasAnyString(features, "structured_outputs"),
                temperature: sampling && hasAnyString(sampling, "temperature"),
              })
            : undefined,
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: pricePerMillion(model.pricing.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
