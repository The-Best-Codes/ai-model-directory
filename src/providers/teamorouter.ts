import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  billing_mode: z.string(),
  service_tier: z.string().nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  cost: z.object({
    input: z.number().nullish(),
    output: z.number().nullish(),
    cache_read: z.number().nullish(),
    cache_creation: z.number().nullish(),
  }),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

export const teamorouterProvider: ProviderDefinition = {
  name: "teamorouter",
  outputDirectory: "data/providers/teamorouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.teamorouter.com/v1/models/pricing",
      { schema: responseSchema, label: "TeamoRouter pricing API error" },
    );

    const models = response.models.filter((model) => !model.service_tier);

    progress?.tick(
      `api.teamorouter.com/v1/models/pricing (${models.length})`,
      true,
    );

    return models.map((model) => {
      const tokenBilled = model.billing_mode === "token";

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        pricing: tokenBilled
          ? compactObject({
              input: nonNegativeNumber(model.cost.input),
              output: nonNegativeNumber(model.cost.output),
              cache_read: nonNegativeNumber(model.cost.cache_read),
              cache_write: nonNegativeNumber(model.cost.cache_creation),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: tokenBilled
          ? undefined
          : { input: ["text" as const], output: ["image" as const] },
      });
    });
  },
};
