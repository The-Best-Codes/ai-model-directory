import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const contextPattern = /^(\d+(?:\.\d+)?)\s*([KM])$/i;

const contextMultipliers: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
};

const apiModelSchema = z.object({
  name: z.string(),
  billing: z.string(),
  contextWindow: z.string().nullish(),
  supportsImages: z.boolean().nullish(),
  inputPricePerMillion: z.number().nullish(),
  outputPricePerMillion: z.number().nullish(),
  cachedInputPricePerMillion: z.number().nullish(),
  cacheWriteInputPricePerMillion: z.number().nullish(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  models: z.array(apiModelSchema),
});

function contextTokens(value: string | null | undefined) {
  const match = value?.trim().match(contextPattern);

  if (!match) {
    return undefined;
  }

  return new Decimal(match[1]!)
    .mul(contextMultipliers[match[2]!.toLowerCase()]!)
    .toNumber();
}

export const jzstokenProvider: ProviderDefinition = {
  name: "jzstoken",
  outputDirectory: "data/providers/jzstoken/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://jzstoken.com/api/pricing", {
      schema: responseSchema,
      label: "JZSTOKEN pricing API error",
    });

    progress?.tick(
      `jzstoken.com/api/pricing (${response.models.length})`,
      true,
    );

    return response.models.map((model) => {
      const tokenBilled = model.billing === "per_token";

      return compactObject({
        id: model.name,
        name: model.name,
        features: tokenBilled
          ? { attachment: model.supportsImages ?? false }
          : undefined,
        pricing: tokenBilled
          ? compactObject({
              input: nonNegativeNumber(model.inputPricePerMillion),
              output: nonNegativeNumber(model.outputPricePerMillion),
              cache_read: nonNegativeNumber(model.cachedInputPricePerMillion),
              cache_write: nonNegativeNumber(
                model.cacheWriteInputPricePerMillion,
              ),
            })
          : undefined,
        limit: compactObject({
          context: contextTokens(model.contextWindow),
        }),
        modalities: tokenBilled
          ? {
              input: model.supportsImages
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : undefined,
      });
    });
  },
};
