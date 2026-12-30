import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceOverrideSchema = z.object({
  utc_days: z.array(z.string()).optional(),
  utc_start: z.number().optional(),
  utc_end: z.number().optional(),
  min_prompt_tokens: z.number().optional(),
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number(),
  context_length: z.number(),
  knowledge_cutoff: z.string().nullable().optional(),
  is_open_weight: z.boolean().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()).optional(),
    output_modalities: z.array(z.string()).optional(),
  }),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    internal_reasoning: z.string().optional(),
    audio: z.string().optional(),
    audio_output: z.string().optional(),
    overrides: z.array(priceOverrideSchema).optional(),
  }),
  top_provider: z.object({
    context_length: z.number().nullish(),
    max_completion_tokens: z.number().nullish(),
  }),
  supported_parameters: z.array(z.string()),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type PriceOverride = z.infer<typeof priceOverrideSchema>;

function minutesFromClock(clock: number): number {
  return Math.floor(clock / 100) * 60 + (clock % 100);
}

function weeklyMinutes(window: PriceOverride): number {
  const start = minutesFromClock(window.utc_start ?? 0);
  const end = minutesFromClock(window.utc_end ?? 0);
  const minutesPerDay = end > start ? end - start : end - start + 24 * 60;

  return minutesPerDay * (window.utc_days?.length ?? 7);
}

function longestWindowPrices(overrides: readonly PriceOverride[] = []) {
  const minutesByPrices = new Map<string, number>();

  for (const override of overrides) {
    const { utc_days, utc_start, utc_end, min_prompt_tokens, ...prices } =
      override;

    if (
      min_prompt_tokens === undefined &&
      (utc_days !== undefined || utc_start !== undefined)
    ) {
      const key = JSON.stringify(prices);

      minutesByPrices.set(
        key,
        (minutesByPrices.get(key) ?? 0) + weeklyMinutes(override),
      );
    }
  }

  const longest = [...minutesByPrices].sort(
    ([, left], [, right]) => right - left,
  )[0];

  return longest
    ? priceOverrideSchema.parse(JSON.parse(longest[0]))
    : undefined;
}

function statedOutputLimit(
  maxOutput: number | null | undefined,
  context: number,
): number | undefined {
  const output = integerGreaterThanZero(maxOutput);
  const placeholders = [
    context,
    new Decimal(context).mul(0.9).floor().toNumber(),
  ];

  return output !== undefined && placeholders.includes(output)
    ? undefined
    : output;
}

export const nousPortalProvider: ProviderDefinition = {
  name: "nous-portal",
  outputDirectory: "data/providers/nous-portal/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://inference-api.nousresearch.com/v1/models",
      {
        schema: responseSchema,
        label: "Nous Portal API error",
      },
    );

    progress?.tick(
      `inference-api.nousresearch.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(model.architecture.output_modalities);
      const pricing = {
        ...model.pricing,
        ...longestWindowPrices(model.pricing.overrides),
      };
      const reasoningPrice = pricePerMillion(pricing.internal_reasoning);
      const context =
        integerGreaterThanZero(model.top_provider.context_length) ??
        model.context_length;
      const hasParameter = (...names: string[]) =>
        model.supported_parameters.length > 0
          ? hasAnyString(model.supported_parameters, ...names)
          : undefined;

      return compactObject({
        id: model.id,
        name: model.name,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.is_open_weight ?? undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture.input_modalities),
          reasoning:
            reasoningPrice !== undefined ||
            hasParameter("reasoning", "reasoning_effort", "include_reasoning"),
          tool_call: hasParameter(
            "tools",
            "tool_choice",
            "parallel_tool_calls",
          ),
          structured_output: hasParameter(
            "structured_outputs",
            "response_format",
          ),
          temperature: hasParameter("temperature"),
        }),
        pricing: compactObject({
          input: pricePerMillion(pricing.prompt),
          output: pricePerMillion(pricing.completion),
          reasoning: reasoningPrice,
          cache_read: pricePerMillion(pricing.input_cache_read),
          cache_write: pricePerMillion(pricing.input_cache_write),
          input_audio: input?.includes("audio")
            ? pricePerMillion(pricing.audio)
            : undefined,
          output_audio: output?.includes("audio")
            ? pricePerMillion(pricing.audio_output)
            : undefined,
        }),
        limit: compactObject({
          context,
          output: output?.includes("text")
            ? statedOutputLimit(
                model.top_provider.max_completion_tokens,
                context,
              )
            : undefined,
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
