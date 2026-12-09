import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  type: z.string(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  capabilities: z.object({
    tools: z.boolean().nullish(),
    structured_output: z.boolean().nullish(),
    reasoning: z.boolean().nullish(),
  }),
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    output: priceSchema,
    cached_input: priceSchema,
    cache_write: priceSchema,
  }),
  lifecycle: z.object({ status: z.string() }).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const coralbricksProvider: ProviderDefinition = {
  name: "coralbricks",
  outputDirectory: "data/providers/coralbricks/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://inference.coralbricks.ai/v1/models",
      { schema: responseSchema, label: "CoralBricks API error" },
    );

    const models = response.data.filter(
      (model) => model.lifecycle?.status !== "retired",
    );

    progress?.tick(
      `inference.coralbricks.ai/v1/models (${models.length})`,
      true,
    );

    return models.map((model) => {
      const cacheWrite = price(model.pricing.cache_write);

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities) ?? false,
          reasoning: model.capabilities.reasoning ?? undefined,
          tool_call: model.capabilities.tools ?? undefined,
          structured_output: model.capabilities.structured_output ?? undefined,
        }),
        pricing: compactObject({
          input: price(model.pricing.input),
          output: price(model.pricing.output),
          cache_read: price(model.pricing.cached_input),
          cache_write: cacheWrite === 0 ? undefined : cacheWrite,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
