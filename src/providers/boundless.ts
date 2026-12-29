import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  serving: z.boolean(),
  contextTokens: z.number().nullish(),
  inputPerMillionTokens: z.number().nullish(),
  outputPerMillionTokens: z.number().nullish(),
  cachedInputPerMillionTokens: z.number().nullish(),
  dataRetention: z.string().nullish(),
  supports: z.array(z.string()),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per_million_tokens"),
  data: z.array(apiModelSchema),
});

function inputModalities(supports: readonly string[]): ModelModality[] {
  return [
    "text",
    ...(hasAnyString(supports, "image input", "vision")
      ? (["image"] as const)
      : []),
    ...(hasAnyString(supports, "audio input") ? (["audio"] as const) : []),
    ...(hasAnyString(supports, "video input") ? (["video"] as const) : []),
  ];
}

export const boundlessProvider: ProviderDefinition = {
  name: "boundless",
  outputDirectory: "data/providers/boundless/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://inference.boundless.network/api/catalog",
      { schema: responseSchema, label: "Boundless catalog API error" },
    );

    const models = response.data.filter((model) => model.serving);

    if (models.length === 0) {
      throw new Error("Boundless catalog API returned no serving models");
    }

    progress?.tick(
      `inference.boundless.network/api/catalog (${models.length})`,
      true,
    );

    return models.map((model) => {
      const input = inputModalities(model.supports);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        open_weights: model.dataRetention === "zdr" ? true : undefined,
        features: compactObject({
          attachment: input.length > 1,
          reasoning: hasAnyString(model.supports, "reasoning"),
          tool_call: hasAnyString(model.supports, "tool-use"),
          structured_output: hasAnyString(model.supports, "structured output")
            ? true
            : undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.inputPerMillionTokens),
          output: nonNegativeNumber(model.outputPerMillionTokens),
          cache_read: nonNegativeNumber(model.cachedInputPerMillionTokens),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextTokens),
        }),
        modalities: { input, output: ["text" as const] },
      });
    });
  },
};
