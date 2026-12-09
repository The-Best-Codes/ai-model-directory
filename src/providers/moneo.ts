import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  context_tokens: z.number().nullish(),
  input_per_1m_usd: z.string().nullish(),
  output_per_1m_usd: z.string().nullish(),
  has_vision: z.boolean().nullish(),
  has_tools: z.boolean().nullish(),
  has_reasoning: z.boolean().nullish(),
  is_image_gen: z.boolean().nullish(),
  availability: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const moneoProvider: ProviderDefinition = {
  name: "moneo",
  outputDirectory: "data/providers/moneo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.moneo.one/v1/models", {
      schema: responseSchema,
      label: "Moneo API error",
    });

    const models = response.data.filter(
      (model) => model.availability === "available",
    );

    progress?.tick(`api.moneo.one/v1/models (${models.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        features: compactObject({
          attachment: model.has_vision ?? undefined,
          reasoning: model.has_reasoning ?? undefined,
          tool_call: model.has_tools ?? undefined,
        }),
        pricing: compactObject({
          input: price(model.input_per_1m_usd),
          output: price(model.output_per_1m_usd),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_tokens),
        }),
        modalities: {
          input: model.has_vision
            ? ["text" as const, "image" as const]
            : ["text" as const],
          output: model.is_image_gen
            ? ["text" as const, "image" as const]
            : ["text" as const],
        },
      }),
    );
  },
};
