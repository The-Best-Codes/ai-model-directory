import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const tierSchema = z.object({
  tier: z.string(),
  selector: z.string(),
  available: z.boolean(),
  input_per_million_usd: z.number().nullish(),
  cached_input_per_million_usd: z.number().nullish(),
  cache_write_per_million_usd: z.number().nullish(),
  output_per_million_usd: z.number().nullish(),
  runtime: z
    .object({
      max_context_tokens: z.number().nullish(),
      max_output_tokens: z.number().nullish(),
      tools: z.boolean().nullish(),
      structured_outputs: z.boolean().nullish(),
      vision: z.boolean().nullish(),
      files: z.boolean().nullish(),
      audio: z.boolean().nullish(),
      video: z.boolean().nullish(),
    })
    .nullish(),
});

const apiModelSchema = z.object({
  name: z.string(),
  kind: z.string(),
  tiers: z.record(z.string(), tierSchema),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  unit: z.literal("per_million_tokens"),
  models: z.array(apiModelSchema),
});

type Tier = z.infer<typeof tierSchema>;

function positivePrice(value: number | null | undefined) {
  return value === 0 ? undefined : nonNegativeNumber(value);
}

function inputModalities(runtime: Tier["runtime"]): ModelModality[] {
  return [
    "text",
    ...(runtime?.vision ? (["image"] as const) : []),
    ...(runtime?.audio ? (["audio"] as const) : []),
    ...(runtime?.video ? (["video"] as const) : []),
    ...(runtime?.files ? (["file"] as const) : []),
  ];
}

export const inferProvider: ProviderDefinition = {
  name: "infer",
  outputDirectory: "data/providers/infer/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://infer.flow7.org/api/public/catalog",
      { schema: responseSchema, label: "Infer catalog API error" },
    );

    const tiers = response.models.flatMap((model) =>
      model.kind === "exact"
        ? Object.values(model.tiers)
            .filter((tier) => tier.available)
            .map((tier) => ({ model, tier }))
        : [],
    );

    progress?.tick(
      `infer.flow7.org/api/public/catalog (${tiers.length})`,
      true,
    );

    return tiers.map(({ model, tier }) => {
      const runtime = tier.runtime;
      const input = inputModalities(runtime);

      return compactObject({
        id: tier.selector,
        name: `${model.name} (${tier.tier})`,
        features: runtime
          ? {
              attachment: input.length > 1,
              tool_call: runtime.tools ?? false,
              structured_output: runtime.structured_outputs ?? false,
            }
          : undefined,
        pricing: compactObject({
          input: nonNegativeNumber(tier.input_per_million_usd),
          output: nonNegativeNumber(tier.output_per_million_usd),
          cache_read: positivePrice(tier.cached_input_per_million_usd),
          cache_write: positivePrice(tier.cache_write_per_million_usd),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(runtime?.max_context_tokens),
          output: integerGreaterThanZero(runtime?.max_output_tokens),
        }),
        modalities: { input, output: ["text" as const] },
      });
    });
  },
};
