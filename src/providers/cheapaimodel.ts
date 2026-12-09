import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingSchema = z.object({
  kind: z.string(),
  inputUsdPerMillion: z.number().nullish(),
  outputUsdPerMillion: z.number().nullish(),
  cacheReadUsdPerMillion: z.number().nullish(),
  cacheWriteUsdPerMillion: z.number().nullish(),
});

const apiModelSchema = z.object({
  name: z.string(),
  displayName: z.string().nullish(),
  pricing: pricingSchema,
  contextLength: z.number().nullish(),
  maxOutputTokens: z.number().nullish(),
  releasedAt: z.string().nullish(),
  knowledgeCutoff: z.string().nullish(),
  inputModalities: z.array(z.string()).nullish(),
  outputModalities: z.array(z.string()).nullish(),
  openWeights: z.object({ weightsUrl: z.string() }).nullish(),
  timeOfDay: z.object({ peak: pricingSchema }).nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

type Pricing = z.infer<typeof pricingSchema>;

function tokenPricing(pricing: Pricing) {
  if (pricing.kind !== "perToken") {
    return undefined;
  }

  const cacheWrite = nonNegativeNumber(pricing.cacheWriteUsdPerMillion);

  return compactObject({
    input: nonNegativeNumber(pricing.inputUsdPerMillion),
    output: nonNegativeNumber(pricing.outputUsdPerMillion),
    cache_read: nonNegativeNumber(pricing.cacheReadUsdPerMillion),
    cache_write: cacheWrite === 0 ? undefined : cacheWrite,
  });
}

export const cheapaimodelProvider: ProviderDefinition = {
  name: "cheapaimodel",
  outputDirectory: "data/providers/cheapaimodel/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cheapaimodel.ai/api/models", {
      schema: responseSchema,
      label: "cheapaimodel API error",
    });

    progress?.tick(
      `cheapaimodel.ai/api/models (${response.models.length})`,
      true,
    );

    return response.models.map((model) =>
      compactObject({
        id: model.name,
        name: model.displayName ?? model.name,
        release_date: timestampFromDateInput(model.releasedAt),
        knowledge_cutoff: timestampFromDateInput(model.knowledgeCutoff),
        open_weights:
          model.openWeights !== undefined
            ? model.openWeights !== null
            : undefined,
        features: {
          attachment: hasAttachmentSource(model.inputModalities) ?? false,
        },
        pricing: tokenPricing(model.timeOfDay?.peak ?? model.pricing),
        limit: compactObject({
          context: integerGreaterThanZero(model.contextLength),
          output: integerGreaterThanZero(model.maxOutputTokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.inputModalities),
          output: filterModalities(model.outputModalities),
        }),
      }),
    );
  },
};
