import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const chatInterfaces = new Set([
  "chat_completions",
  "anthropic_messages",
  "responses",
]);

const modalitiesByInterface: Record<
  string,
  { input: ModelModality[]; output: ModelModality[] }
> = {
  image_generations: { input: ["text"], output: ["image"] },
  video_generations: { input: ["text"], output: ["video"] },
  audio_transcriptions: { input: ["audio"], output: ["text"] },
  audio_speech: { input: ["text"], output: ["audio"] },
};

const apiModelSchema = z.object({
  id: z.string(),
  node: z.object({
    max_context_tokens: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
    supports_function_calling: z.boolean().nullish(),
    api_interface: z.string(),
    is_reasoning: z.boolean().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const humainProvider: ProviderDefinition = {
  name: "humain",
  outputDirectory: "data/providers/humain/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://platform.node.humain.com/api/v1/models",
      { schema: responseSchema, label: "HUMAIN API error" },
    );

    progress?.tick(
      `platform.node.humain.com/api/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const node = model.node;
      const chat = chatInterfaces.has(node.api_interface);

      return compactObject({
        id: model.id,
        name: model.id,
        features: chat
          ? {
              reasoning: node.is_reasoning ?? false,
              tool_call: node.supports_function_calling ?? false,
            }
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(node.max_context_tokens),
          output: integerGreaterThanZero(node.max_output_tokens),
        }),
        modalities: chat
          ? { output: ["text" as const] }
          : modalitiesByInterface[node.api_interface],
      });
    });
  },
};
