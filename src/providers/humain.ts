import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const chatInterfaces = new Set([
  "chat_completions",
  "anthropic_messages",
  "responses",
]);

const modalitiesByInterface: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] } | undefined
> = {
  image_generations: { input: ["text"], output: ["image"] },
  video_generations: { input: ["text"], output: ["video"] },
  audio_transcriptions: { input: ["audio"], output: ["text"] },
  audio_speech: { input: ["text"], output: ["audio"] },
  embeddings: { input: ["text"] },
  rerank: { input: ["text"] },
};

const interfacesWithoutTokenLimits = new Set([
  "image_generations",
  "audio_speech",
]);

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

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiNode = z.infer<typeof apiModelSchema>["node"];

function buildLimit(node: ApiNode): ModelRecord["limit"] {
  if (interfacesWithoutTokenLimits.has(node.api_interface)) {
    return undefined;
  }

  const context = integerGreaterThanZero(node.max_context_tokens);
  const output = integerGreaterThanZero(node.max_output_tokens);

  return compactObject({
    context,
    output: output === context ? undefined : output,
  });
}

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
          ? compactObject({
              reasoning: node.is_reasoning || undefined,
              tool_call: node.supports_function_calling ?? undefined,
            })
          : undefined,
        limit: buildLimit(node),
        modalities: chat
          ? { output: ["text" as const] }
          : modalitiesByInterface[node.api_interface],
      });
    });
  },
};
