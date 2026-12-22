import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { modelSchema, type ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  code: z.literal(0),
  data: z.object({
    groups: z.array(
      z.object({
        models: z.array(
          z.object({
            name: modelSchema.shape.id,
            pricing: z
              .object({ billing_mode: z.string().optional() })
              .optional(),
          }),
        ),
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
    const billingModesById = new Map<string, Set<string | undefined>>();

    for (const group of response.data.groups) {
      for (const model of group.models) {
        const billingModes = billingModesById.get(model.name) ?? new Set();
        billingModes.add(model.pricing?.billing_mode);
        billingModesById.set(model.name, billingModes);
      }
    }

    if (billingModesById.size === 0) {
      throw new Error("Vooqi public model catalog returned no models");
    }

    progress?.tick(
      `vooqi.xyz public model catalog (${billingModesById.size})`,
      true,
    );

    return [...billingModesById.keys()].sort().map((id): ModelRecord => {
      const model: ModelRecord = { id, name: id };
      const billingModes = billingModesById.get(id)!;

      if (billingModes.size === 1 && billingModes.has("image")) {
        model.modalities = { output: ["image"] };
      }

      return model;
    });
  },
};
