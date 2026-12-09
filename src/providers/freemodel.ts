import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const freemodelProvider: ProviderDefinition = {
  name: "freemodel",
  outputDirectory: "data/providers/freemodel/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cc.freemodel.dev/v1/models", {
      schema: responseSchema,
      label: "FreeModel API error",
    });

    progress?.tick(
      `cc.freemodel.dev/v1/models (${response.data.length})`,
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
