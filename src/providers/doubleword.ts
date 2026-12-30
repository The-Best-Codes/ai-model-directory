import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokensPerMillion = new Decimal(1_000_000);

const tierSchema = z.object({
  input: z.number().nullish(),
  output: z.number().nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  type: z.string(),
  capabilities: z.array(z.string()),
  pricing: z.object({ realtime: tierSchema.nullish() }).passthrough(),
  cachePricing: z
    .object({
      enabled: z.boolean(),
      readMultiplier: z.number().nullish(),
      writeMultiplier5m: z.number().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

function perMillion(value: number | null | undefined) {
  return value === null || value === undefined || value < 0
    ? undefined
    : new Decimal(value).mul(tokensPerMillion);
}

function cachePrice(
  input: Decimal | undefined,
  multiplier: number | null | undefined,
) {
  return input && multiplier !== null && multiplier !== undefined
    ? input.mul(multiplier).toNumber()
    : undefined;
}

export const doublewordProvider: ProviderDefinition = {
  name: "doubleword",
  outputDirectory: "data/providers/doubleword/models",
  paused: true,
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://docs.doubleword.ai/api/models", {
      schema: responseSchema,
      label: "Doubleword API error",
    });

    progress?.tick(
      `docs.doubleword.ai/api/models (${response.models.length})`,
      true,
    );

    return response.models.map((model) => {
      const generation = model.type === "Generation";
      const input = perMillion(model.pricing.realtime?.input);
      const cache = model.cachePricing?.enabled
        ? model.cachePricing
        : undefined;

      return compactObject({
        id: model.id,
        name: model.displayName ?? model.id,
        features: generation
          ? {
              attachment: hasAnyString(model.capabilities, "vision"),
              reasoning: hasAnyString(model.capabilities, "reasoning"),
            }
          : undefined,
        pricing: compactObject({
          input: input?.toNumber(),
          output: generation
            ? perMillion(model.pricing.realtime?.output)?.toNumber()
            : undefined,
          cache_read: cachePrice(input, cache?.readMultiplier),
          cache_write: cachePrice(input, cache?.writeMultiplier5m),
        }),
      });
    });
  },
};
