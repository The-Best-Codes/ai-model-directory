import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  parseCommaSet,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://aihubmix.com/api/v1/models";
const smartRouterId = "auto";

const timeRangesSchema = z.object({ ranges: z.array(z.string()) });

const promotionSchema = z.object({
  off_percent: z.number(),
  absolute: z.object({ start: z.string(), end: z.string() }).optional(),
  daily: timeRangesSchema.optional(),
});

const pricingLineSchema = z.object({
  billable: z.string(),
  unit: z.string(),
  cost_usd: z.number(),
  tier: z
    .object({
      default: z.boolean().optional(),
      time_condition: timeRangesSchema.partial().optional(),
    })
    .optional(),
});

const modelSchema = z.object({
  model_id: z.string(),
  model_name: z.string().optional(),
  features: z.string().optional(),
  input_modalities: z.string().optional(),
  output_modalities: z.string().optional(),
  max_output: z.number().optional(),
  context_length: z.number().optional(),
  release_date: z.string().optional(),
  last_updated: z.string().optional(),
  open_weights: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  tool_call: z.boolean().optional(),
  pricing: z
    .object({
      input: z.number().optional(),
      output: z.number().optional(),
      cache_read: z.number().optional(),
      cache_write: z.number().optional(),
    })
    .optional(),
  pricing_source: z.string().optional(),
  pricing_lines: z.array(pricingLineSchema).optional(),
  promotion: promotionSchema.nullish(),
});

const responseSchema = z.object({ data: z.array(modelSchema).min(1) });

type AihubmixModel = z.infer<typeof modelSchema>;

const textTokenBillables = [
  "prompt_tokens",
  "input_text_tokens",
  "completion_tokens",
  "output_text_tokens",
];

function parseModalities(value: string | undefined) {
  return filterModalities(
    [...parseCommaSet(value)].map((entry) =>
      entry === "pdf" || entry === "document" ? "file" : entry,
    ),
  );
}

function parseDate(value: string | undefined) {
  return timestampFromDateInput(value?.replace(/-(\d)(?=-|$)/g, "-0$1"));
}

function minutesPerDay(ranges: readonly string[] = []): number {
  return ranges.reduce((total, range) => {
    const [start = 0, end = 0] = range.split("-").map((clock) => {
      const [hours = 0, minutes = 0] = clock.split(":").map(Number);
      return hours * 60 + minutes;
    });

    return total + (end > start ? end - start : end - start + 24 * 60);
  }, 0);
}

function promotionMultiplier(promotion: AihubmixModel["promotion"]): Decimal {
  const now = Date.now();
  const isActive =
    minutesPerDay(promotion?.daily?.ranges) >= 24 * 60 - 1 ||
    (promotion?.absolute !== undefined &&
      Date.parse(promotion.absolute.start) <= now &&
      now < Date.parse(promotion.absolute.end));

  return new Decimal(100)
    .minus(isActive ? (promotion?.off_percent ?? 0) : 0)
    .div(100);
}

function parsePricing(model: AihubmixModel) {
  const tokenLines = (model.pricing_lines ?? []).filter(
    (line) => line.unit === "million_tokens",
  );
  const outputModalities = parseModalities(model.output_modalities);
  const isTokenPriced =
    model.pricing_source === "legacy_ratio"
      ? model.model_id !== smartRouterId &&
        !(
          outputModalities?.includes("video") &&
          !outputModalities.includes("text")
        )
      : tokenLines.some((line) => textTokenBillables.includes(line.billable));

  if (!model.pricing || !isTokenPriced) {
    return undefined;
  }

  const linePrice = (billable: string) => {
    const lines = tokenLines.filter((line) => line.billable === billable);
    const line =
      lines.find(
        (entry) => minutesPerDay(entry.tier?.time_condition?.ranges) > 12 * 60,
      ) ?? lines.find((entry) => entry.tier?.default);

    return nonNegativeNumber(line?.cost_usd);
  };

  const input =
    linePrice("prompt_tokens") ?? nonNegativeNumber(model.pricing.input);
  const output =
    linePrice("completion_tokens") ?? nonNegativeNumber(model.pricing.output);

  const multiplier = promotionMultiplier(model.promotion);
  const discounted = (price: number | undefined) =>
    price === undefined ? undefined : multiplier.mul(price).toNumber();

  return compactObject({
    input: discounted(input),
    output: output === 0 && input !== 0 ? undefined : discounted(output),
    cache_read: discounted(
      linePrice("cached_tokens") ?? nonNegativeNumber(model.pricing.cache_read),
    ),
    cache_write: discounted(
      linePrice("cache_write_tokens") ??
        nonNegativeNumber(model.pricing.cache_write),
    ),
    input_audio: discounted(linePrice("input_audio_tokens")),
    output_audio: discounted(linePrice("output_audio_tokens")),
  });
}

export const aihubmixProvider: ProviderDefinition = {
  name: "aihubmix",
  outputDirectory: "data/providers/aihubmix/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "AIHubMix API error",
    });

    progress?.tick(
      `aihubmix.com/api/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = parseModalities(model.input_modalities);
      const context = integerGreaterThanZero(model.context_length);
      const maxOutput = integerGreaterThanZero(model.max_output);

      return compactObject({
        id: model.model_id,
        name: model.model_name?.trim() || model.model_id,
        release_date: parseDate(model.release_date),
        last_updated: parseDate(model.last_updated),
        open_weights: model.open_weights,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.reasoning,
          tool_call: model.tool_call,
          structured_output: parseCommaSet(model.features).has(
            "structured_outputs",
          )
            ? true
            : undefined,
        }),
        pricing: parsePricing(model),
        limit: compactObject({
          context,
          output: maxOutput === context ? undefined : maxOutput,
        }),
        modalities: compactObject({
          input,
          output: parseModalities(model.output_modalities),
        }),
      });
    });
  },
};
