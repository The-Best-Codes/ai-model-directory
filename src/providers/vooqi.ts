import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { modelSchema } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  code: z.literal(0),
  data: z.object({
    groups: z.array(
      z.object({
        models: z.array(z.object({ name: modelSchema.shape.id })),
      }),
    ),
  }),
});

export const vooqiProvider: ProviderDefinition = {
  name: "vooqi",
  outputDirectory: "data/providers/vooqi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://vooqi.xyz/api/v1/model-plaza?timezone=Asia%2FShanghai",
      { schema: responseSchema, label: "Vooqi public model catalog error" },
    );
    const modelIds = new Set(
      response.data.groups.flatMap((group) =>
        group.models.map((model) => model.name),
      ),
    );

    if (modelIds.size === 0) {
      throw new Error("Vooqi public model catalog returned no models");
    }

    progress?.tick(`vooqi.xyz public model catalog (${modelIds.size})`, true);

    return [...modelIds].sort().map((id) => ({ id, name: id }));
  },
};
