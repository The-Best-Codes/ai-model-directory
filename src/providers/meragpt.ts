import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  meragpt: z.object({
    name: z.string().nullish(),
    available: z.boolean(),
    context_window: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
    pricing: z.object({
      input_usd_per_million_tokens: z.number().nullish(),
      output_usd_per_million_tokens: z.number().nullish(),
    }),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function positivePrice(value: number | null | undefined) {
  return value === 0 ? undefined : nonNegativeNumber(value);
}

export const meragptProvider: ProviderDefinition = {
  name: "meragpt",
  outputDirectory: "data/providers/meragpt/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://meragpt.com/v1/models", {
      schema: responseSchema,
      label: "meraGPT API error",
    });

    const models = response.data.filter((model) => model.meragpt.available);

    progress?.tick(`meragpt.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const details = model.meragpt;

      return compactObject({
        id: model.id,
        name: details.name ?? model.id,
        pricing: compactObject({
          input: positivePrice(details.pricing.input_usd_per_million_tokens),
          output: positivePrice(details.pricing.output_usd_per_million_tokens),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(details.context_window),
          output: integerGreaterThanZero(details.max_output_tokens),
        }),
        modalities: { input: ["text" as const], output: ["text" as const] },
      });
    });
  },
};
