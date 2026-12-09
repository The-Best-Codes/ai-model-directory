import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { timestampFromUnixSeconds } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const munitoProvider: ProviderDefinition = {
  name: "munito",
  outputDirectory: "data/providers/munito/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.munito.ai/inference/v1/models",
      {
        schema: responseSchema,
        label: "Munito AI API error",
      },
    );

    progress?.tick(
      `api.munito.ai/inference/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
      }),
    );
  },
};
