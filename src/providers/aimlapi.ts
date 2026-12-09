import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  translatedFrom: z.string().nullish(),
  info: z.object({
    name: z.string().nullish(),
    releasedAt: z.string().nullish(),
    contextLength: z.number().nullish(),
    outputMax: z.number().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

const chatTypes = new Set([
  "openai/chat-completions",
  "openai/responses/submit",
  "anthropic/messages",
]);

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output: ModelModality[] }
> = {
  "openai/chat-completions": { input: ["text"], output: ["text"] },
  "openai/responses/submit": { input: ["text"], output: ["text"] },
  "anthropic/messages": { input: ["text"], output: ["text"] },
  "openai/image-generations": { input: ["text"], output: ["image"] },
  "openai/image-editing": { input: ["text", "image"], output: ["image"] },
  "internal/video-generations/submit": { input: ["text"], output: ["video"] },
  "internal/text-to-speech": { input: ["text"], output: ["audio"] },
  "internal/audio-generations/submit": { input: ["text"], output: ["audio"] },
  "internal/speech-to-text/submit": { input: ["audio"], output: ["text"] },
  "internal/optical-character-recognition": {
    input: ["image", "file"],
    output: ["text"],
  },
  "openai/embeddings": { input: ["text"], output: [] },
};

function preferredEntry(entries: ApiModel[]) {
  return (
    entries.find(
      (entry) => chatTypes.has(entry.type) && !entry.translatedFrom,
    ) ??
    entries.find((entry) => entry.type in modalitiesByType) ??
    entries[0]!
  );
}

export const aimlapiProvider: ProviderDefinition = {
  name: "aimlapi",
  outputDirectory: "data/providers/aimlapi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.aimlapi.com/v1/models", {
      schema: responseSchema,
      label: "AI/ML API error",
    });

    const entriesById = Map.groupBy(response.data, (model) => model.id);

    progress?.tick(`api.aimlapi.com/v1/models (${entriesById.size})`, true);

    return [...entriesById.values()].map((entries) => {
      const model = preferredEntry(entries);
      const modalities = modalitiesByType[model.type];

      return compactObject({
        id: model.id,
        name: model.info.name ?? model.id,
        release_date: timestampFromDateInput(model.info.releasedAt),
        limit: compactObject({
          context: integerGreaterThanZero(model.info.contextLength),
          output: integerGreaterThanZero(model.info.outputMax),
        }),
        modalities: modalities
          ? compactObject({
              input: modalities.input,
              output:
                modalities.output.length > 0 ? modalities.output : undefined,
            })
          : undefined,
      });
    });
  },
};
