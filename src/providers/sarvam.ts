import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  display_name: z.string().nullish(),
  supports_image_input: z.boolean().nullish(),
  supports_video_input: z.boolean().nullish(),
  supports_audio_input: z.boolean().nullish(),
  supports_tools: z.boolean().nullish(),
  context_length: z.number().nullish(),
  reasoning: z.object({}).passthrough().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function inputModalities(model: ApiModel): ModelModality[] {
  return [
    "text" as const,
    ...(model.supports_image_input ? (["image"] as const) : []),
    ...(model.supports_audio_input ? (["audio"] as const) : []),
    ...(model.supports_video_input ? (["video"] as const) : []),
  ];
}

export const sarvamProvider: ProviderDefinition = {
  name: "sarvam",
  outputDirectory: "data/providers/sarvam/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.sarvam.ai/v2/models", {
      schema: responseSchema,
      label: "Sarvam AI API error",
    });

    progress?.tick(`api.sarvam.ai/v2/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = model.type === "chat";
      const input = inputModalities(model);

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: chat
          ? {
              attachment: input.length > 1,
              reasoning: Boolean(model.reasoning),
              tool_call: model.supports_tools ?? false,
            }
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: chat ? { input, output: ["text" as const] } : undefined,
      });
    });
  },
};
