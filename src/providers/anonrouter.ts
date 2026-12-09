import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const listedAvailability = new Set(["available", "preview"]);

const outputByModality: Record<string, ModelModality> = {
  text: "text",
  image: "image",
  audio: "audio",
};

const apiModelSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  primaryModality: z.string(),
  contextTokens: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  inputPriceUsdPerMillion: z.number().nullish(),
  outputPriceUsdPerMillion: z.number().nullish(),
  cacheReadPriceUsdPerMillion: z.number().nullish(),
  cacheWritePriceUsdPerMillion: z.number().nullish(),
  features: z.array(z.string()),
  releasedAt: z.string().nullish(),
  availability: z.string(),
  callable: z.boolean(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function inputModalities(model: ApiModel): ModelModality[] {
  return [
    "text",
    ...(hasAnyString(model.features, "vision") ? (["image"] as const) : []),
    ...(hasAnyString(model.features, "audio-input")
      ? (["audio"] as const)
      : []),
    ...(hasAnyString(model.features, "video-input")
      ? (["video"] as const)
      : []),
  ];
}

export const anonrouterProvider: ProviderDefinition = {
  name: "anonrouter",
  outputDirectory: "data/providers/anonrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://anonrouter.ai/api/site/nav-catalog",
      { schema: responseSchema, label: "AnonRouter catalog API error" },
    );

    const models = response.models.filter(
      (model) => model.callable && listedAvailability.has(model.availability),
    );

    progress?.tick(
      `anonrouter.ai/api/site/nav-catalog (${models.length})`,
      true,
    );

    return models.map((model) => {
      const chat = model.primaryModality === "text";
      const output = outputByModality[model.primaryModality];
      const input = inputModalities(model);

      return compactObject({
        id: model.id,
        name: model.displayName ?? model.id,
        release_date: timestampFromDateInput(model.releasedAt),
        features: chat
          ? {
              attachment: input.length > 1,
              reasoning: hasAnyString(model.features, "reasoning"),
              tool_call: hasAnyString(model.features, "tool-calling"),
              structured_output: hasAnyString(model.features, "json-schema"),
            }
          : undefined,
        pricing: chat
          ? compactObject({
              input: nonNegativeNumber(model.inputPriceUsdPerMillion),
              output: nonNegativeNumber(model.outputPriceUsdPerMillion),
              cache_read: nonNegativeNumber(model.cacheReadPriceUsdPerMillion),
              cache_write: nonNegativeNumber(
                model.cacheWritePriceUsdPerMillion,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.contextTokens),
          output: integerGreaterThanZero(model.maxOutputTokens),
        }),
        modalities: output
          ? { input: chat ? input : ["text" as const], output: [output] }
          : undefined,
      });
    });
  },
};
