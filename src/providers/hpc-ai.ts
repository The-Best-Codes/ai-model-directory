import Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiBaseUrl = "https://www.hpc-ai.com/api/maas";
const placeholderOutputShare = 0.9;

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

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const modelDetailSchema = z.object({
  id: z.string(),
  max_output_length: z.number().nullish(),
  supported_sampling_parameters: z.array(z.string()).nullish(),
  hugging_face_id: z.string().nullish(),
});

const discountPlanSchema = z.object({
  discounts: z
    .array(z.object({ modelId: z.string(), discountFactor: z.number() }))
    .nullish(),
});

function price(value: string | null | undefined, discountFactor: number) {
  return value
    ? nonNegativeNumber(new Decimal(value).mul(discountFactor).toNumber())
    : undefined;
}

function outputLimit(
  context: number | null | undefined,
  value: number | null | undefined,
) {
  const output = integerGreaterThanZero(value);
  const isPlaceholder =
    context &&
    output &&
    new Decimal(context).mul(placeholderOutputShare).floor().lte(output);

  return isPlaceholder ? undefined : output;
}

export const hpcAiProvider: ProviderDefinition = {
  name: "hpc-ai",
  outputDirectory: "data/providers/hpc-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(`${apiBaseUrl}/v1/models`, {
      schema: responseSchema,
      label: "HPC-AI models API error",
    });

    progress?.tick(
      `hpc-ai.com/api/maas/v1/models (${response.data.length})`,
      true,
    );

    const plan = await fetchJson(`${apiBaseUrl}/pricing/public-toc-plan`, {
      schema: discountPlanSchema,
      label: "HPC-AI public discount plan API error",
    });
    const discountFactors = new Map(
      plan.discounts
        ?.filter(
          ({ discountFactor }) => discountFactor > 0 && discountFactor < 1,
        )
        .map(({ modelId, discountFactor }) => [modelId, discountFactor]),
    );

    progress?.tick(
      `hpc-ai.com/api/maas/pricing/public-toc-plan (${discountFactors.size})`,
      true,
    );

    const details = new Map(
      await mapWithConcurrency(response.data, 4, async ({ id }) => {
        const detail = await fetchJson(
          `${apiBaseUrl}/v1/model?model_id=${encodeURIComponent(id)}`,
          { schema: modelDetailSchema, label: `HPC-AI ${id} API error` },
        );

        return [id, detail] as const;
      }),
    );

    progress?.tick(`hpc-ai.com/api/maas/v1/model (${details.size})`, true);

    return response.data.map((model) => {
      const detail = details.get(model.id);
      const parameters = detail?.supported_sampling_parameters;
      const discountFactor = discountFactors.get(model.id) ?? 1;
      const pricing = model.pricing.find((entry) => entry.min_context === 0);
      const input = filterModalities(model.input_modalities);

      return compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: detail?.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: (input?.length ?? 0) > 1,
          reasoning: hasAnyString(model.supported_features, "reasoning"),
          tool_call: hasAnyString(model.supported_features, "tools"),
          structured_output: hasAnyString(
            model.supported_features,
            "structured_outputs",
          ),
          temperature: parameters?.length
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: pricing
          ? compactObject({
              input: price(pricing.prompt, discountFactor),
              output: price(pricing.completion, discountFactor),
              cache_read: price(pricing.input_cache_read, discountFactor),
              cache_write: price(
                pricing.input_cache_write_by_ttl?.["5m"] ??
                  pricing.input_cache_write,
                discountFactor,
              ),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model.context_length, detail?.max_output_length),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
