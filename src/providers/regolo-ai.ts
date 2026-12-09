import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const regoloAiProvider: ProviderDefinition = {
  name: "regolo-ai",
  outputDirectory: "data/providers/regolo-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.regolo.ai/v1/models", {
      schema: responseSchema,
      label: "Regolo AI API error",
    });

    progress?.tick(`api.regolo.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
      }),
    );
  },
};
