import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  usd_per_million_tokens: z.object({
    input: z.number().nullish(),
    cached_input: z.number().nullish(),
    output_including_reasoning: z.number().nullish(),
  }),
  opencode_configured_limits_tokens: z
    .object({
      context: z.number().nullish(),
      output: z.number().nullish(),
    })
    .nullish(),
  function_calling: z.boolean().nullish(),
});

const responseSchema = z.object({
  billing: z.object({ currency: z.literal("USD") }),
  models: z.array(apiModelSchema),
});

export const antirefusalProvider: ProviderDefinition = {
  name: "antirefusal",
  outputDirectory: "data/providers/antirefusal/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://antirefusal.com/models.json", {
      schema: responseSchema,
      label: "Anti-Refusal API error",
    });

    progress?.tick(
      `antirefusal.com/models.json (${response.models.length})`,
      true,
    );

    return response.models.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: false,
          tool_call: model.function_calling ?? undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.usd_per_million_tokens.input),
          output: nonNegativeNumber(
            model.usd_per_million_tokens.output_including_reasoning,
          ),
          cache_read: nonNegativeNumber(
            model.usd_per_million_tokens.cached_input,
          ),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.opencode_configured_limits_tokens?.context,
          ),
          output: integerGreaterThanZero(
            model.opencode_configured_limits_tokens?.output,
          ),
        }),
        modalities: {
          input: ["text" as const],
          output: ["text" as const],
        },
      }),
    );
  },
};
