import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingRowPattern =
  /^\|\s*`([^`]+)`\s*\|\s*\\?\$([\d.]+)\s*\|\s*\\?\$([\d.]+)\s*\|$/gm;

const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

function parsePricing(markdown: string) {
  const pricing = new Map<string, { input?: number; output?: number }>();

  for (const [, id, input, output] of markdown.matchAll(pricingRowPattern)) {
    if (id && input && output) {
      pricing.set(id, {
        input: nonNegativeNumber(Number(input)),
        output: nonNegativeNumber(Number(output)),
      });
    }
  }

  return pricing;
}

export const saladCloudProvider: ProviderDefinition = {
  name: "salad-cloud",
  outputDirectory: "data/providers/salad-cloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://ai.salad.cloud/v1/models", {
      schema: modelsResponseSchema,
      label: "SaladCloud AI Gateway models API error",
    });

    progress?.tick(`ai.salad.cloud/v1/models (${response.data.length})`, true);

    const pricing = parsePricing(
      await fetchText(
        "https://docs.salad.com/ai-gateway/reference/pricing.md",
        { label: "SaladCloud AI Gateway pricing page error" },
      ),
    );

    progress?.tick(
      `docs.salad.com/ai-gateway/reference/pricing.md (${pricing.size})`,
      pricing.size > 0,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        pricing: compactObject(pricing.get(model.id) ?? {}),
      }),
    );
  },
};
