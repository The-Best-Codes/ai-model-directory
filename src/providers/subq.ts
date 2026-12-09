import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const subqProvider: ProviderDefinition = {
  name: "subq",
  outputDirectory: "data/providers/subq/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.subq.ai/v1/models", {
      schema: responseSchema,
      label: "SubQ API error",
    });

    progress?.tick(`api.subq.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
      }),
    );
  },
};
