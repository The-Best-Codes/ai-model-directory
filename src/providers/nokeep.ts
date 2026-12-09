import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  type: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
  pricing: z.object({
    usd_per_million: z
      .object({
        in: z.number().nullish(),
        cached_in: z.number().nullish(),
        out: z.number().nullish(),
      })
      .nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const nokeepProvider: ProviderDefinition = {
  name: "nokeep",
  outputDirectory: "data/providers/nokeep/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://nokeep.ai/v1/models", {
      schema: responseSchema,
      label: "nokeep API error",
    });

    progress?.tick(`nokeep.ai/v1/models (${response.data.length})`, true);

    return response.data.map((model) => {
      const chat = model.type === null || model.type === undefined;
      const prices = model.pricing.usd_per_million;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: chat
          ? {
              attachment: hasAttachmentSource(model.input_modalities) ?? false,
              reasoning: (model.reasoning_efforts?.length ?? 0) > 0,
            }
          : undefined,
        pricing: prices
          ? compactObject({
              input: nonNegativeNumber(prices.in),
              output: nonNegativeNumber(prices.out),
              cache_read: nonNegativeNumber(prices.cached_in),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: chat
            ? ["text" as const]
            : filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
