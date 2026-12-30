import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSource,
  parseCommaSet,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  root: z.string().nullish(),
  owned_by: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  context_length: z.number().optional(),
  max_model_len: z.number().optional(),
  max_output_length: z.number().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
  supported_sampling_parameters: z.array(z.string()).optional(),
  pricing: z
    .object({
      prompt: z.number().optional(),
      completion: z.number().optional(),
      input_cache_read: z.number().optional(),
    })
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const selfHostedEngines = new Set(["vllm", "sglang"]);

function hasPublicWeights(model: z.infer<typeof apiModelSchema>): boolean {
  return Boolean(
    model.hugging_face_id ||
    (model.root && selfHostedEngines.has(model.owned_by ?? "")),
  );
}

export const chutesProvider: ProviderDefinition = {
  name: "chutes",
  outputDirectory: "data/providers/chutes/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://llm.chutes.ai/v1/models", {
      schema: responseSchema,
      label: "Chutes API error",
    });

    progress?.tick(`llm.chutes.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const input = filterModalities(model.input_modalities);
      const output = filterModalities(model.output_modalities);
      const features = parseCommaSet(model.supported_features?.join(","));
      const featuresProvided = features.size > 0;
      const context = integerGreaterThanZero(
        model.context_length ?? model.max_model_len,
      );
      const outputLimit = integerGreaterThanZero(model.max_output_length);

      return compactObject({
        id: model.id,
        name: model.id,
        open_weights: hasPublicWeights(model) || undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning: featuresProvided ? features.has("reasoning") : undefined,
          tool_call: featuresProvided ? features.has("tools") : undefined,
          structured_output: featuresProvided
            ? features.has("structured_outputs")
            : undefined,
          temperature: model.supported_sampling_parameters?.length
            ? model.supported_sampling_parameters.includes("temperature")
            : undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.prompt),
          output: nonNegativeNumber(model.pricing?.completion),
          cache_read: nonNegativeNumber(model.pricing?.input_cache_read),
        }),
        limit: compactObject({
          context,
          output: outputLimit === context ? undefined : outputLimit,
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
