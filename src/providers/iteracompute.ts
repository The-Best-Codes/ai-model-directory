import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const limitsSchema = z
  .object({
    context_tokens: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
  })
  .nullish();

const apiModelSchema = z.object({
  id: z.string(),
  model_disclosure: z.object({
    model_parameters: z
      .object({
        limits: limitsSchema,
        features: z
          .object({
            tools: z.boolean().nullish(),
            reasoning: z.boolean().nullish(),
            vision: z.boolean().nullish(),
            json_mode: z.boolean().nullish(),
            streaming: z.boolean().nullish(),
            image_generation: z.boolean().nullish(),
          })
          .nullish(),
        parameters: z
          .object({
            temperature: z.object({ supported: z.boolean() }).nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  model_specification: limitsSchema,
  pricing: z.object({
    currency: z.literal("USD"),
    unit: z.literal("per_1m_tokens"),
    input: priceSchema,
    cached_input: priceSchema,
    cache_write: priceSchema,
    output: priceSchema,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

export const iteracomputeProvider: ProviderDefinition = {
  name: "iteracompute",
  outputDirectory: "data/providers/iteracompute/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.iteracompute.com/v1/models", {
      schema: responseSchema,
      label: "IteraCompute API error",
    });

    progress?.tick(
      `api.iteracompute.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const parameters = model.model_disclosure.model_parameters;
      const features = parameters?.features;
      const limits = parameters?.limits;
      const chat = features?.streaming === true;
      const input: ModelModality[] = features?.vision
        ? ["text", "image"]
        : ["text"];
      const output: ModelModality[] = features?.image_generation
        ? ["text", "image"]
        : ["text"];

      return compactObject({
        id: model.id,
        name: model.id,
        features: chat
          ? compactObject({
              attachment: features?.vision ?? undefined,
              reasoning: features?.reasoning ?? undefined,
              tool_call: features?.tools ?? undefined,
              structured_output: features?.json_mode ?? undefined,
              temperature: parameters?.parameters?.temperature?.supported,
            })
          : undefined,
        pricing: compactObject({
          input: price(model.pricing.input),
          output: price(model.pricing.output),
          cache_read: price(model.pricing.cached_input),
          cache_write: price(model.pricing.cache_write),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.context_window ??
              model.model_specification?.context_tokens ??
              limits?.context_tokens,
          ),
          output: integerGreaterThanZero(
            model.max_output_tokens ??
              model.model_specification?.max_output_tokens ??
              limits?.max_output_tokens,
          ),
        }),
        modalities: chat ? { input, output } : undefined,
      });
    });
  },
};
