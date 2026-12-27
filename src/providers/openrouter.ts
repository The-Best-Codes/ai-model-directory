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
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const priceOverrideSchema = z.object({
  utc_days: z.array(z.string()).optional(),
  utc_start: z.number().optional(),
  utc_end: z.number().optional(),
  min_prompt_tokens: z.number().optional(),
  min_unit_index: z.number().optional(),
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
  audio: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  created: z.number(),
  context_length: z.number().nullable(),
  knowledge_cutoff: z.string().nullable().optional(),
  is_open_weight: z.boolean().nullish(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    internal_reasoning: z.string().optional(),
    audio: z.string().optional(),
    audio_output: z.string().optional(),
    image: z.string().optional(),
    image_token: z.string().optional(),
    image_output: z.string().optional(),
    request: z.string().optional(),
    overrides: z.array(priceOverrideSchema).optional(),
  }),
  top_provider: z.object({
    context_length: z.number().nullish(),
    max_completion_tokens: z.number().nullish(),
  }),
  supported_parameters: z.array(z.string()),
  reasoning: z.object({}).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type PriceOverride = z.infer<typeof priceOverrideSchema>;

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function outputsText(model: ApiModel): boolean {
  return model.architecture.output_modalities.includes("text");
}

function minutesFromClock(clock: number): number {
  return Math.floor(clock / 100) * 60 + (clock % 100);
}

function weeklyMinutes(window: PriceOverride): number {
  const start = minutesFromClock(window.utc_start ?? 0);
  const end = minutesFromClock(window.utc_end ?? 0);
  const minutesPerDay = end > start ? end - start : end - start + 24 * 60;

  return minutesPerDay * (window.utc_days?.length ?? 7);
}

function longestWindowPrices(model: ApiModel) {
  const candidates = new Map<string, { minutes: number; prices: object }>();

  for (const override of model.pricing.overrides ?? []) {
    const isTimeWindow =
      override.utc_start !== undefined || override.utc_days !== undefined;

    if (
      !isTimeWindow ||
      override.min_prompt_tokens !== undefined ||
      override.min_unit_index !== undefined
    ) {
      continue;
    }

    const prices = compactObject({
      prompt: override.prompt,
      completion: override.completion,
      input_cache_read: override.input_cache_read,
      input_cache_write: override.input_cache_write,
      audio: override.audio,
    });
    const key = JSON.stringify(prices);

    candidates.set(key, {
      minutes: (candidates.get(key)?.minutes ?? 0) + weeklyMinutes(override),
      prices,
    });
  }

  return [...candidates.values()].sort(
    (left, right) => right.minutes - left.minutes,
  )[0]?.prices;
}

function isPositivePrice(value: string | undefined): boolean {
  return value !== undefined && new Decimal(value).gt(0);
}

function isTokenPriced(model: ApiModel): boolean {
  const outputs = model.architecture.output_modalities;
  const pricing = model.pricing;
  const hasPromptPrice = isPositivePrice(pricing.prompt);
  const hasCompletionPrice = isPositivePrice(pricing.completion);

  if (!hasPromptPrice && !hasCompletionPrice) {
    return (
      (outputsText(model) || !outputs.includes("video")) &&
      ![
        pricing.request,
        pricing.image,
        pricing.image_token,
        pricing.image_output,
        pricing.audio,
        pricing.audio_output,
      ].some(isPositivePrice)
    );
  }

  return outputs.includes("speech") || outputs.includes("transcription")
    ? hasPromptPrice && hasCompletionPrice
    : true;
}

function tokenPricing(
  model: ApiModel,
  modalities: NonNullable<ModelRecord["modalities"]>,
): ModelRecord["pricing"] {
  if (!isTokenPriced(model)) {
    return undefined;
  }

  const pricing = { ...model.pricing, ...longestWindowPrices(model) };
  const outputPrice =
    !outputsText(model) && modalities.output?.includes("image")
      ? pricing.image_output
      : pricing.completion;

  return compactObject({
    input: pricePerMillion(pricing.prompt),
    output: pricePerMillion(outputPrice),
    reasoning: pricePerMillion(pricing.internal_reasoning),
    cache_read: pricePerMillion(pricing.input_cache_read),
    cache_write: pricePerMillion(pricing.input_cache_write),
    input_audio: modalities.input?.includes("audio")
      ? pricePerMillion(pricing.audio)
      : undefined,
    output_audio: modalities.output?.includes("audio")
      ? pricePerMillion(pricing.audio_output)
      : undefined,
  });
}

function statedOutputLimit(
  maxOutput: number | null | undefined,
  context: number | undefined,
): number | undefined {
  const output = integerGreaterThanZero(maxOutput);
  const placeholders =
    context === undefined
      ? []
      : [context, new Decimal(context).mul(0.9).floor().toNumber()];

  return output !== undefined && placeholders.includes(output)
    ? undefined
    : output;
}

export const openrouterProvider: ProviderDefinition = {
  name: "openrouter",
  outputDirectory: "data/providers/openrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://openrouter.ai/api/v1/models?output_modalities=all",
      { schema: responseSchema, label: "OpenRouter API error" },
    );

    progress?.tick(
      `openrouter.ai/api/v1/models (${response.data.length})`,
      true,
    );

    const textModelsFirst = [
      ...response.data.filter(outputsText),
      ...response.data.filter((model) => !outputsText(model)),
    ];

    return textModelsFirst.map((model) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(
        model.architecture.output_modalities.map(
          (modality) => schemaModalities.get(modality) ?? modality,
        ),
      );
      const modalities = compactObject({ input, output });
      const context =
        integerGreaterThanZero(model.top_provider.context_length) ??
        integerGreaterThanZero(model.context_length);
      const hasParameter = (...names: string[]) =>
        model.supported_parameters.length > 0
          ? hasAnyString(model.supported_parameters, ...names)
          : undefined;
      const hasReasoningMetadata =
        Boolean(model.reasoning) ||
        pricePerMillion(model.pricing.internal_reasoning) !== undefined;

      return compactObject({
        id: model.id,
        name: model.name,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.is_open_weight ?? undefined,
        features: compactObject({
          attachment:
            hasAttachmentSource(model.architecture.input_modalities) ?? false,
          reasoning:
            hasReasoningMetadata ||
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
        pricing: tokenPricing(model, modalities),
        limit: compactObject({
          context,
          output: outputsText(model)
            ? statedOutputLimit(
                model.top_provider.max_completion_tokens,
                context,
              )
            : undefined,
        }),
        modalities,
      });
    });
  },
};
