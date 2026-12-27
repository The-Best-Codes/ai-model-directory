import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const listedStatuses = new Set([
  "MODEL_STATUS_ACTIVE",
  "MODEL_STATUS_DEPRECATED",
]);

const placeholderOutputShare = new Decimal("0.9");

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

function outputLimit(
  value: number | null | undefined,
  context: number | undefined,
) {
  const output = integerGreaterThanZero(value);
  const isPlaceholder =
    output !== undefined &&
    context !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return isPlaceholder ? undefined : output;
}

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

    if (models.length === 0) {
      throw new Error("Kimchi model prices API returned no available models");
    }

    progress?.tick(
      `api.cast.ai/ai-optimizer/v1beta/model-prices (${models.length})`,
      true,
    );

    return models.map((model) => {
      const input = filterModalities(model.inputModalities);
      const chat = model.type === "chat";
      const context = integerGreaterThanZero(model.contextWindow);

      return compactObject({
        id: model.model,
        name: model.displayName ?? model.model,
        features: chat
          ? compactObject({
              attachment: hasAttachmentSupport(input),
              reasoning: model.reasoningSupported ?? undefined,
              tool_call: model.toolCallSupported ?? undefined,
            })
          : undefined,
        pricing: compactObject({
          input: pricePerMillion(model.inputPriceUsd),
          output: pricePerMillion(model.outputPriceUsd),
          cache_read: pricePerMillion(model.cachedInputPriceUsd),
        }),
        limit: compactObject({
          context,
          output: outputLimit(model.maxOutputTokens, context),
        }),
        modalities: chat
          ? compactObject({ input, output: ["text" as const] })
          : undefined,
      });
    });
  },
};
