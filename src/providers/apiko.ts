import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  capabilities: z.array(z.string()),
  context: z.number().nullish(),
  status: z.string(),
  releasedAt: z.string().nullish(),
  pricing: z.object({
    inputPer1M: z.number().nullish(),
    outputPer1M: z.number().nullish(),
    cachePer1M: z.number().nullish(),
    currency: z.literal("USD"),
  }),
});

const responseSchema = z.object({
  data: z.object({ models: z.array(apiModelSchema) }),
});

export const apikoProvider: ProviderDefinition = {
  name: "apiko",
  outputDirectory: "data/providers/apiko/models",
  paused: true,
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://apiko.app/api/public/models", {
      schema: responseSchema,
      label: "APIKO API error",
    });

    const models = response.data.models;

    progress?.tick(`apiko.app/api/public/models (${models.length})`, true);

    return models.map((model) => {
      const chat = hasAnyString(model.capabilities, "chat");
      const vision = hasAnyString(model.capabilities, "vision");

      return compactObject({
        id: model.id,
        name: model.displayName ?? model.id,
        release_date: timestampFromDateInput(model.releasedAt),
        features: compactObject({
          attachment: vision || undefined,
          tool_call: hasAnyString(model.capabilities, "tools") || undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing.inputPer1M),
          output: nonNegativeNumber(model.pricing.outputPer1M),
          cache_read: nonNegativeNumber(model.pricing.cachePer1M),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context),
        }),
        modalities: chat
          ? {
              input: vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : undefined,
      });
    });
  },
};
