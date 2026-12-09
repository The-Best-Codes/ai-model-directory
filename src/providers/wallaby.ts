import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  label: z.string().nullish(),
  ours: z.object({
    input: z.number().nullish(),
    output: z.number().nullish(),
    cacheHitInput: z.number().nullish(),
  }),
  context_length: z.number().nullish(),
  max_output: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per 1M tokens"),
  models: z.array(apiModelSchema),
});

export const wallabyProvider: ProviderDefinition = {
  name: "wallaby",
  outputDirectory: "data/providers/wallaby/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://wallabytoken.com/pricing.json", {
      schema: responseSchema,
      label: "Wallaby pricing API error",
    });

    progress?.tick(
      `wallabytoken.com/pricing.json (${response.models.length})`,
      true,
    );

    return response.models.map((model) =>
      compactObject({
        id: model.id,
        name: model.label ?? model.id,
        features: {
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning: (model.reasoning_efforts?.length ?? 0) > 0,
        },
        pricing: compactObject({
          input: nonNegativeNumber(model.ours.input),
          output: nonNegativeNumber(model.ours.output),
          cache_read: nonNegativeNumber(model.ours.cacheHitInput),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: ["text" as const],
        }),
      }),
    );
  },
};
