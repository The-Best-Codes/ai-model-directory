import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  kind: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: z.object({
    currency: z.literal("usd"),
    input_per_million: z.number().nullish(),
    cached_input_per_million: z.number().nullish(),
    output_per_million: z.number().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const modalitiesByKind: Record<string, ModelRecord["modalities"]> = {
  chat: { input: ["text"], output: ["text"] },
  image: { input: ["text"], output: ["image"] },
};

export const nodecodeProvider: ProviderDefinition = {
  name: "nodecode",
  outputDirectory: "data/providers/nodecode/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.nodecode.ai/v1/models", {
      schema: responseSchema,
      label: "Nodecode API error",
    });

    progress?.tick(`api.nodecode.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing.input_per_million),
          output: nonNegativeNumber(model.pricing.output_per_million),
          cache_read: nonNegativeNumber(model.pricing.cached_input_per_million),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: modalitiesByKind[model.kind],
      }),
    );
  },
};
