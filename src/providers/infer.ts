import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = 0.9;

const tierSchema = z.object({
  tier: z.string(),
  selector: z.string(),
  available: z.boolean(),
  input_per_million_usd: z.number().nullish(),
  cached_input_per_million_usd: z.number().nullish(),
  cache_write_per_million_usd: z.number().nullish(),
  output_per_million_usd: z.number().nullish(),
  generation: z
    .object({
      unit: z.enum(["generated_image", "generated_second"]),
      reference_image: z.string().nullish(),
    })
    .nullish(),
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
  models: z.array(apiModelSchema).min(1),
});

type Tier = z.infer<typeof tierSchema>;

function positivePrice(value: number | null | undefined) {
  return value === 0 ? undefined : nonNegativeNumber(value);
}

function inputModalities({ runtime, generation }: Tier): ModelModality[] {
  return [
    "text",
    ...(runtime?.vision || generation?.reference_image === "required"
      ? (["image"] as const)
      : []),
    ...(runtime?.audio ? (["audio"] as const) : []),
    ...(runtime?.video ? (["video"] as const) : []),
    ...(runtime?.files ? (["file"] as const) : []),
  ];
}

function outputModality({ generation }: Tier): ModelModality {
  if (!generation) {
    return "text";
  }

  return generation.unit === "generated_image" ? "image" : "video";
}

function tokenLimit(runtime: Tier["runtime"]) {
  const context = integerGreaterThanZero(runtime?.max_context_tokens);
  const output = integerGreaterThanZero(runtime?.max_output_tokens);
  const isPlaceholderOutput =
    context !== undefined &&
    output !== undefined &&
    output >=
      new Decimal(context).mul(placeholderOutputShare).floor().toNumber();

  return compactObject({
    context,
    output: isPlaceholderOutput ? undefined : output,
  });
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
      Object.values(model.tiers)
        .filter(
          (tier) =>
            tier.available && (model.kind === "exact" || tier.generation),
        )
        .map((tier) => ({ model, tier })),
    );

    if (tiers.length === 0) {
      throw new Error("Infer catalog has no available models");
    }

    progress?.tick(
      `infer.flow7.org/api/public/catalog (${tiers.length})`,
      true,
    );

    return tiers.map(({ model, tier }) => {
      const runtime = tier.runtime;
      const input = inputModalities(tier);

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
        pricing: tier.generation
          ? undefined
          : compactObject({
              input: nonNegativeNumber(tier.input_per_million_usd),
              output: nonNegativeNumber(tier.output_per_million_usd),
              cache_read: positivePrice(tier.cached_input_per_million_usd),
              cache_write: positivePrice(tier.cache_write_per_million_usd),
            }),
        limit: tier.generation ? undefined : tokenLimit(runtime),
        modalities: { input, output: [outputModality(tier)] },
      });
    });
  },
};
