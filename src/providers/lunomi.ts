import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceList = z.object({
  currency: z.literal("USD"),
  unit: z.literal("million_tokens"),
  tier: z.literal("standard"),
  models: z
    .array(
      z.object({
        id: z.string().min(1),
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cache_read: z.number().nonnegative(),
        context_length: z.number().int().positive(),
        max_output: z.number().int().positive(),
      }),
    )
    .min(1),
});

export const lunomiProvider: ProviderDefinition = {
  name: "lunomi",
  outputDirectory: "data/providers/lunomi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://lunomi.io/pricing.json", {
      schema: priceList,
      label: "Lunomi standard pricing",
    });
    progress?.tick("lunomi.io/pricing.json", true);
    return response.models.map((model) => ({
      id: model.id,
      name: model.id,
      pricing: {
        input: model.input,
        output: model.output,
        cache_read: model.cache_read,
      },
      limit: { context: model.context_length, output: model.max_output },
      modalities: {
        input: filterModalities(["text"]),
        output: filterModalities(["text"]),
      },
      features: {
        reasoning: !model.id.endsWith("-nothink"),
        temperature: true,
        structured_output: true,
        tool_call: true,
      },
    }));
  },
};
