import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  model: z.string(),
  name: z.string().nullish(),
  inferenceReady: z.boolean().nullish(),
  inputPerMillion: z.number().nullish(),
  cachedInputPerMillion: z.number().nullish(),
  outputPerMillion: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  contextLimit: z.number().nullish(),
  toolCalling: z.boolean().nullish(),
  reasoning: z.boolean().nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

export const oathbreakerProvider: ProviderDefinition = {
  name: "oathbreaker",
  outputDirectory: "data/providers/oathbreaker/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://oathbreaker.ai/api/config", {
      schema: responseSchema,
      label: "Oathbreaker API error",
    });

    const models = response.models.filter(
      (model) => model.inferenceReady !== false,
    );

    progress?.tick(`oathbreaker.ai/api/config (${models.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.model,
        name: model.name ?? model.model,
        features: compactObject({
          attachment: false,
          reasoning: model.reasoning ?? undefined,
          tool_call: model.toolCalling ?? undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.inputPerMillion),
          output: nonNegativeNumber(model.outputPerMillion),
          cache_read: nonNegativeNumber(model.cachedInputPerMillion),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextLimit),
          output: integerGreaterThanZero(model.maxOutputTokens),
        }),
        modalities: { input: ["text"], output: ["text"] },
      }),
    );
  },
};
