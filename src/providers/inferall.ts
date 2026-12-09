import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { pricePerMillion } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const inferallProvider: ProviderDefinition = {
  name: "inferall",
  outputDirectory: "data/providers/inferall/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.inferall.ai/v1/models", {
      schema: responseSchema,
      label: "InferAll API error",
    });

    progress?.tick(`api.inferall.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
        }),
      }),
    );
  },
};
