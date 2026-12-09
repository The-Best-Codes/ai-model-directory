import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  supported_reasoning_levels: z
    .array(z.object({ effort: z.string() }))
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const logitsProvider: ProviderDefinition = {
  name: "logits",
  outputDirectory: "data/providers/logits/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.logits.com/v1/models", {
      schema: responseSchema,
      label: "Logits API error",
    });

    progress?.tick(`api.logits.com/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning: (model.supported_reasoning_levels?.length ?? 0) > 0,
        },
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      }),
    );
  },
};
