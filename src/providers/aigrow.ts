import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const aigrowProvider: ProviderDefinition = {
  name: "aigrow",
  outputDirectory: "data/providers/aigrow/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://aigrow.gg/v1/models", {
      schema: responseSchema,
      label: "AIGROW API error",
    });

    progress?.tick(`aigrow.gg/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.display_name ?? model.name ?? model.id,
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
      }),
    );
  },
};
