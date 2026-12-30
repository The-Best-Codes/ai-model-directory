import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const ratesSchema = z.object({
  input_per_1m: z.number(),
  output_per_1m: z.number(),
  cached_input_per_1m: z.number().optional(),
});

const apiModelSchema = ratesSchema.extend({
  id: z.string(),
  name: z.string().optional(),
  time_of_day_pricing: z.object({ off_peak: ratesSchema }).optional(),
  context_tokens: z.number().optional(),
  max_output_tokens: z.number().optional(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per 1,000,000 tokens"),
  models: z.array(apiModelSchema).min(1),
});

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function withoutPlaceholderOutput(
  limit: ModelRecord["limit"],
): ModelRecord["limit"] {
  const isShareOfContext =
    limit?.context !== undefined &&
    new Decimal(limit.context)
      .mul(0.9)
      .floor()
      .eq(limit.output ?? 0);

  return isShareOfContext ? { context: limit.context } : limit;
}

export const adzukiProvider: ProviderDefinition = {
  name: "adzuki",
  outputDirectory: "data/providers/adzuki/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://adzukiai.com/pricing.json", {
      schema: responseSchema,
      label: "Adzuki AI price list error",
    });

    progress?.tick(
      `adzukiai.com/pricing.json (${response.models.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.models.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.id));
      const matchedLimit = withoutPlaceholderOutput(matched?.limit);
      const rates = model.time_of_day_pricing?.off_peak ?? model;

      return compactObject({
        id: model.id,
        name: model.name ?? matched?.name ?? model.id,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: compactObject({
          input: rates.input_per_1m,
          output: rates.output_per_1m,
          cache_read: rates.cached_input_per_1m,
        }),
        limit: compactObject({
          context: model.context_tokens ?? matchedLimit?.context,
          output: model.max_output_tokens ?? matchedLimit?.output,
        }),
        modalities: matched?.modalities,
      });
    });
  },
};
