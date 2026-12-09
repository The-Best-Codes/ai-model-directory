import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingSchema = z.object({
  prompt: z.string().nullish(),
  completion: z.string().nullish(),
  input_cache_read: z.string().nullish(),
  input_cache_write: z.string().nullish(),
  input_cache_write_by_ttl: z.record(z.string(), z.string()).nullish(),
  min_context: z.number(),
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  display_name: z.string().nullish(),
  context_length: z.number().nullish(),
  pricing: z.array(pricingSchema),
  supported_features: z.array(z.string()).nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value ? nonNegativeNumber(Number(value)) : undefined;
}

export const hpcAiProvider: ProviderDefinition = {
  name: "hpc-ai",
  outputDirectory: "data/providers/hpc-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://www.hpc-ai.com/api/maas/v1/models",
      { schema: responseSchema, label: "HPC-AI models API error" },
    );

    progress?.tick(
      `hpc-ai.com/api/maas/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const pricing = model.pricing.find((entry) => entry.min_context === 0);
      const input = filterModalities(model.input_modalities);

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: {
          attachment: (input?.length ?? 0) > 1,
          reasoning: hasAnyString(model.supported_features, "reasoning"),
          tool_call: hasAnyString(model.supported_features, "tools"),
          structured_output: hasAnyString(
            model.supported_features,
            "structured_outputs",
          ),
        },
        pricing: pricing
          ? compactObject({
              input: price(pricing.prompt),
              output: price(pricing.completion),
              cache_read: price(pricing.input_cache_read),
              cache_write: price(
                pricing.input_cache_write_by_ttl?.["5m"] ??
                  pricing.input_cache_write,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
