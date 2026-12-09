import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const confidentialAiProvider: ProviderDefinition = {
  name: "confidential-ai",
  outputDirectory: "data/providers/confidential-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.confidential.ai/v1/models", {
      schema: responseSchema,
      label: "Confidential AI API error",
    });

    progress?.tick(
      `api.confidential.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
      }),
    );
  },
};
