import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  pricing: z.object({
    input_per_million_tokens: z.number().nullish(),
    output_per_million_tokens: z.number().nullish(),
    currency: z.literal("USD"),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const dinferenceProvider: ProviderDefinition = {
  name: "dinference",
  outputDirectory: "data/providers/dinference/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://panel.dinference.com/api/public/models",
      { schema: responseSchema, label: "DInference models API error" },
    );

    progress?.tick(
      `panel.dinference.com/api/public/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing.input_per_million_tokens),
          output: nonNegativeNumber(model.pricing.output_per_million_tokens),
        }),
      }),
    );
  },
};
