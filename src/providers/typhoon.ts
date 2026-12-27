import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z
  .array(
    z.object({
      id: z.string(),
      display_name: z.string().optional(),
    }),
  )
  .min(1);

function modalitiesFor(id: string) {
  if (id.includes("asr")) {
    return { input: filterModalities(["audio"]), output: ["text" as const] };
  }

  if (id.includes("ocr")) {
    return {
      input: filterModalities(["text", "image", "file"]),
      output: ["text" as const],
    };
  }

  return { input: filterModalities(["text"]), output: ["text" as const] };
}

export const typhoonProvider: ProviderDefinition = {
  name: "typhoon",
  outputDirectory: "data/providers/typhoon/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://api.opentyphoon.ai/v1/models", {
      schema: responseSchema,
      label: "Typhoon models API error",
    });
    progress?.tick(
      `https://api.opentyphoon.ai/v1/models (${response.length})`,
      true,
    );

    return response.map((model) => {
      const modalities = modalitiesFor(model.id);
      const chat = model.id.includes("instruct");

      return compactObject({
        id: model.id,
        name: model.display_name,
        open_weights: true,
        modalities: compactObject(modalities),
        features: compactObject({
          attachment: hasAttachmentSupport(modalities.input),
          temperature: chat ? true : undefined,
        }),
      });
    });
  },
};
