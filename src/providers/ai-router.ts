import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const modelPriceSchema = z.object({
  model: z.string(),
  display_name: z.string().nullish(),
  input: z.number().nullish(),
  output: z.number().nullish(),
  cache_write: z.number().nullish(),
  cache_read: z.number().nullish(),
  unit: z.literal("1M tokens"),
  reasoning_options: z.array(z.string()).nullish(),
});

const responseSchema = z.object({
  data: z.object({
    platform_currency: z.literal("USD"),
    opencode_model_prices: z.array(modelPriceSchema),
  }),
});

export const aiRouterProvider: ProviderDefinition = {
  name: "ai-router",
  outputDirectory: "data/providers/ai-router/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.ai-router.dev/api/v1/payment/public/catalog",
      { schema: responseSchema, label: "AI-ROUTER catalog API error" },
    );

    const prices = response.data.opencode_model_prices;

    progress?.tick(
      `api.ai-router.dev/api/v1/payment/public/catalog (${prices.length})`,
      true,
    );

    return prices.map((price) =>
      compactObject({
        id: price.model,
        name: price.display_name ?? price.model,
        features: {
          reasoning: (price.reasoning_options?.length ?? 0) > 0,
        },
        pricing: compactObject({
          input: nonNegativeNumber(price.input),
          output: nonNegativeNumber(price.output),
          cache_read: nonNegativeNumber(price.cache_read),
          cache_write: nonNegativeNumber(price.cache_write),
        }),
      }),
    );
  },
};
