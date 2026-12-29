import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tieredPriceSchema = z.union([z.number(), z.array(z.number())]).nullish();

const pricingSchema = z.object({
  billing_unit: z.string().optional(),
  input: tieredPriceSchema,
  output: tieredPriceSchema,
  cached_input: tieredPriceSchema,
  cache_creation: tieredPriceSchema,
  reasoning: tieredPriceSchema,
  audio_input: tieredPriceSchema,
  audio_output: tieredPriceSchema,
  image_output: tieredPriceSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  service_tier: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  params: z
    .object({
      temperature: z.unknown().optional(),
      reasoning: z.unknown().optional(),
    })
    .nullish(),
  pricing: pricingSchema.nullish(),
  list_pricing: pricingSchema.nullish(),
  recurring_price_windows: z
    .array(
      z.object({
        start: z.string(),
        end: z.string(),
        active: z.boolean().nullish(),
        discount_percent: z.number().nullish(),
      }),
    )
    .nullish(),
  release: z.object({ date: z.string().nullish() }).nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({
  models: z.array(apiModelSchema),
  total: z.number(),
});

const modalityAliases = new Map<string, ModelModality>([
  ["pdf", "file"],
  ["speech", "audio"],
  ["sound", "audio"],
  ["music", "audio"],
  ["transcription", "text"],
]);

function normalizeModalities(
  values: readonly string[] | null | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => modalityAliases.get(value) ?? value),
  );
}

function basePrice(
  value: z.infer<typeof tieredPriceSchema>,
): number | undefined {
  return nonNegativeNumber(Array.isArray(value) ? value[0] : value);
}

function minutesOfDay(time: string): number {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function usualPricing(model: ApiModel) {
  const windows = model.recurring_price_windows ?? [];
  const windowMinutes = windows.reduce(
    (total, { start, end }) =>
      total + ((minutesOfDay(end) - minutesOfDay(start) + 1440) % 1440),
    0,
  );
  const windowIsUsual = windowMinutes > 720;
  const windowIsActive = windows.some((window) => window.active);

  if (windowIsActive === windowIsUsual) {
    return { pricing: model.pricing, multiplier: new Decimal(1) };
  }

  if (windowIsActive) {
    return {
      pricing: model.list_pricing ?? model.pricing,
      multiplier: new Decimal(1),
    };
  }

  return {
    pricing: model.pricing,
    multiplier: new Decimal(100)
      .sub(windows[0]?.discount_percent ?? 0)
      .div(100),
  };
}

function modelPricing(model: ApiModel) {
  const { pricing, multiplier } = usualPricing(model);

  if (pricing?.billing_unit !== "per_mtok") {
    return undefined;
  }

  const price = (value: z.infer<typeof tieredPriceSchema>) => {
    const base = basePrice(value);
    return base === undefined ? undefined : multiplier.mul(base).toNumber();
  };
  const output = price(pricing.output);
  const hasMediaOutputPrice = Boolean(
    price(pricing.audio_output) || price(pricing.image_output),
  );

  return compactObject({
    input: price(pricing.input),
    output: output === 0 && hasMediaOutputPrice ? undefined : output,
    cache_read: price(pricing.cached_input),
    cache_write: price(pricing.cache_creation),
    reasoning: price(pricing.reasoning),
    input_audio: price(pricing.audio_input),
    output_audio: price(pricing.audio_output),
  });
}

function outputLimit(model: ApiModel): number | undefined {
  const context = integerGreaterThanZero(model.context_window);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    output <= context &&
    new Decimal(output).gte(new Decimal(context).mul(0.9));

  return isPlaceholder ? undefined : output;
}

export const opperProvider: ProviderDefinition = {
  name: "opper",
  outputDirectory: "data/providers/opper/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const { models, total } = await fetchJson(
      "https://api.opper.ai/v3/models?limit=0",
      { schema: responseSchema, label: "Opper API error" },
    );

    if (models.length === 0 || models.length !== total) {
      throw new Error(
        `Opper API returned ${models.length} of ${total} expected models`,
      );
    }

    progress?.tick(`${models.length} models`, true);

    const callableModels = models.filter(
      (model) => model.service_tier !== "batch",
    );

    return callableModels.map((model) => {
      const capabilities = model.capabilities;
      const input = normalizeModalities(model.input_modalities);
      const output = normalizeModalities(model.output_modalities);
      const isText = model.output_modalities?.includes("text") ?? false;

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromDateInput(model.release?.date),
        features: compactObject({
          attachment: input
            ? input.some((entry) => entry !== "text")
            : undefined,
          reasoning:
            isText && capabilities
              ? hasAnyString(capabilities, "reasoning", "thinking") ||
                Boolean(model.params?.reasoning)
              : undefined,
          tool_call:
            isText && capabilities
              ? hasAnyString(capabilities, "tools")
              : undefined,
          structured_output:
            isText && capabilities
              ? hasAnyString(capabilities, "structured_output")
              : undefined,
          temperature:
            isText && model.params
              ? model.params.temperature !== undefined
              : undefined,
        }),
        pricing: modelPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_window),
          output: outputLimit(model),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
