import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const listedStatuses = new Set([
  "MODEL_STATUS_ACTIVE",
  "MODEL_STATUS_DEPRECATED",
]);

const apiModelSchema = z.object({
  model: z.string(),
  displayName: z.string().nullish(),
  type: z.string(),
  inputModalities: z.array(z.string()).nullish(),
  toolCallSupported: z.boolean().nullish(),
  reasoningSupported: z.boolean().nullish(),
  contextWindow: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  inputPriceUsd: z.string().nullish(),
  outputPriceUsd: z.string().nullish(),
  cachedInputPriceUsd: z.string().nullish(),
  status: z.string(),
});

const responseSchema = z.object({ modelPrices: z.array(apiModelSchema) });

export const kimchiProvider: ProviderDefinition = {
  name: "kimchi",
  outputDirectory: "data/providers/kimchi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.cast.ai/ai-optimizer/v1beta/model-prices",
      { schema: responseSchema, label: "Kimchi model prices API error" },
    );

    const models = response.modelPrices.filter((model) =>
      listedStatuses.has(model.status),
    );

    progress?.tick(
      `api.cast.ai/ai-optimizer/v1beta/model-prices (${models.length})`,
      true,
    );

    return models.map((model) => {
      const input = filterModalities(model.inputModalities);
      const chat = model.type === "chat";

      return compactObject({
        id: model.model,
        name: model.displayName ?? model.model,
        features: chat
          ? {
              attachment: (input?.length ?? 0) > 1,
              reasoning: model.reasoningSupported ?? false,
              tool_call: model.toolCallSupported ?? false,
            }
          : undefined,
        pricing: compactObject({
          input: pricePerMillion(model.inputPriceUsd),
          output: pricePerMillion(model.outputPriceUsd),
          cache_read: pricePerMillion(model.cachedInputPriceUsd),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextWindow),
          output: integerGreaterThanZero(model.maxOutputTokens),
        }),
        modalities: chat
          ? { input: input ?? ["text" as const], output: ["text" as const] }
          : undefined,
      });
    });
  },
};
