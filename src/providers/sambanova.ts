import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
    input_cache_write: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function positivePricePerMillion(value: string | null | undefined) {
  const price = pricePerMillion(value);

  return price === 0 ? undefined : price;
}

export const sambanovaProvider: ProviderDefinition = {
  name: "sambanova",
  outputDirectory: "data/providers/sambanova/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.sambanova.ai/v1/models", {
      schema: responseSchema,
      label: "SambaNova API error",
    });

    progress?.tick(
      `api.sambanova.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        pricing: compactObject({
          input: pricePerMillion(model.pricing.prompt),
          output: pricePerMillion(model.pricing.completion),
          cache_read: positivePricePerMillion(model.pricing.input_cache_read),
          cache_write: positivePricePerMillion(model.pricing.input_cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
      }),
    );
  },
};
