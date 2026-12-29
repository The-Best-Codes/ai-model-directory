import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const beeProvider: ProviderDefinition = {
  name: "bee",
  outputDirectory: "data/providers/bee/models",
  paused: true,
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.bee.heossi.com/bee/models", {
      schema: responseSchema,
      label: "Bee API error",
    });

    progress?.tick(
      `api.bee.heossi.com/bee/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
      }),
    );
  },
};
