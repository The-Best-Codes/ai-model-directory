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
  imageInput: z.object({}).nullish(),
  toolCalling: z.boolean().nullish(),
  reasoning: z.boolean().nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema).min(1) });

const listingSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), context_length: z.number().nullish() }))
    .min(1),
});

export const oathbreakerProvider: ProviderDefinition = {
  name: "oathbreaker",
  outputDirectory: "data/providers/oathbreaker/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const [response, listing] = await Promise.all([
      fetchJson("https://oathbreaker.ai/api/config", {
        schema: responseSchema,
        label: "Oathbreaker API error",
      }),
      fetchJson("https://oathbreaker.ai/v1/models", {
        schema: listingSchema,
        label: "Oathbreaker models API error",
      }),
    ]);

    const contextById = new Map(
      listing.data.map((model) => [model.id, model.context_length]),
    );

    const models = response.models.filter(
      (model) => model.inferenceReady !== false && contextById.has(model.model),
    );

    if (models.length === 0) {
      throw new Error("Oathbreaker returned no callable models");
    }

    progress?.tick(`oathbreaker.ai/api/config (${models.length})`, true);
    progress?.tick(`oathbreaker.ai/v1/models (${listing.data.length})`, true);

    return models.map((model) =>
      compactObject({
        id: model.model,
        name: model.name ?? model.model,
        features: compactObject({
          attachment: Boolean(model.imageInput),
          reasoning: model.reasoning ?? undefined,
          tool_call: model.toolCalling ?? undefined,
          structured_output: true,
          temperature: true,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.inputPerMillion),
          output: nonNegativeNumber(model.outputPerMillion),
          cache_read: nonNegativeNumber(model.cachedInputPerMillion),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(contextById.get(model.model)),
          output: integerGreaterThanZero(model.maxOutputTokens),
        }),
        modalities: {
          input: model.imageInput ? ["text", "image"] : ["text"],
          output: ["text"],
        },
      }),
    );
  },
};
