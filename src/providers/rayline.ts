import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.object({
    vision: z.boolean().nullish(),
    tools: z.boolean().nullish(),
    reasoning: z.boolean().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const raylineProvider: ProviderDefinition = {
  name: "rayline",
  outputDirectory: "data/providers/rayline/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.rayline.ai/v1/models", {
      schema: responseSchema,
      label: "Rayline API error",
    });

    progress?.tick(`api.rayline.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const capabilities = model.capabilities;

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: capabilities.vision ?? undefined,
          reasoning: capabilities.reasoning ?? undefined,
          tool_call: capabilities.tools ?? undefined,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: {
          input: capabilities.vision
            ? ["text" as const, "image" as const]
            : ["text" as const],
          output: ["text" as const],
        },
      });
    });
  },
};
