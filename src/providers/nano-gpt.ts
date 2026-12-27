import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiBaseUrl = "https://nano-gpt.com/api/v1";
const placeholderCreated = Date.UTC(2024, 0, 1) / 1_000;
const minutesPerWeek = 7 * 24 * 60;
const audioModalities = new Set(["music", "voice"]);

const pricingAdjustmentSchema = z.object({
  kind: z.string(),
  multiplier: z.number().nullish(),
  applies_to: z.array(z.string()).nullish(),
  active: z.boolean().nullish(),
  windows: z
    .array(
      z.object({
        days: z.array(z.string()),
        start_time: z.string(),
        end_time: z.string(),
      }),
    )
    .nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  open_weights: z.boolean().nullish(),
  available: z.boolean().nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
  capabilities: z
    .object({
      reasoning: z.boolean().nullish(),
      tool_calling: z.boolean().nullish(),
      structured_output: z.boolean().nullish(),
      pdf_upload: z.boolean().nullish(),
    })
    .nullish(),
  sampling_parameters: z
    .object({
      status: z.string().nullish(),
      supported_parameters: z.array(z.string()).nullish(),
    })
    .nullish(),
  pricing: z
    .object({
      prompt: z.number().nullish(),
      completion: z.number().nullish(),
      cacheReadInputPer1kTokens: z.number().nullish(),
      cacheWriteInputPer1kTokens: z.number().nullish(),
      audio_input: z.number().nullish(),
      currency: z.string().nullish(),
      unit: z.string().nullish(),
    })
    .nullish(),
  pricing_adjustments: z.array(pricingAdjustmentSchema).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const embeddingResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().nullish(),
        input_modalities: z.array(z.string()).nullish(),
        max_tokens: z.number().nullish(),
        pricing: z
          .object({
            per_million_tokens: z.number().nullish(),
            currency: z.string().nullish(),
          })
          .nullish(),
      }),
    )
    .min(1),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type PricingAdjustment = z.infer<typeof pricingAdjustmentSchema>;

function parseTokenPrice(
  value: number | null | undefined,
  currency: string | null | undefined,
  unit: string | null | undefined,
): number | undefined {
  if (currency !== "USD" || unit !== "per_million_tokens") {
    return undefined;
  }

  return nonNegativeNumber(value);
}

function minutesFromClock(clock: string): number {
  const [hours = 0, minutes = 0] = clock.split(":").map(Number);

  return hours * 60 + minutes;
}

function coversMostOfWeek(adjustment: PricingAdjustment): boolean {
  const minutes = (adjustment.windows ?? []).reduce(
    (total, window) =>
      total +
      (minutesFromClock(window.end_time) -
        minutesFromClock(window.start_time)) *
        window.days.length,
    0,
  );

  return minutes * 2 > minutesPerWeek;
}

function usualPrice(
  model: ApiModel,
  field: string,
  price: number | undefined,
): number | undefined {
  const inactiveUsualRate = model.pricing_adjustments?.find(
    (adjustment) =>
      adjustment.kind === "recurring_utc_window" &&
      adjustment.active === false &&
      adjustment.applies_to?.includes(field) &&
      coversMostOfWeek(adjustment),
  );

  return price === undefined
    ? undefined
    : new Decimal(price).mul(inactiveUsualRate?.multiplier ?? 1).toNumber();
}

function statedOutputLimit(model: ApiModel): number | undefined {
  const output = integerGreaterThanZero(model.max_output_tokens);
  const context = integerGreaterThanZero(model.context_length);

  return output !== undefined &&
    context !== undefined &&
    new Decimal(context).mul(0.9).floor().lte(output)
    ? undefined
    : output;
}

function supportsTemperature(model: ApiModel): boolean | undefined {
  return model.sampling_parameters?.status === "declared"
    ? model.sampling_parameters.supported_parameters?.includes("temperature")
    : undefined;
}

function parsePer1kTokenPrice(
  value: number | null | undefined,
  currency: string | null | undefined,
  unit: string | null | undefined,
): number | undefined {
  const price = parseTokenPrice(value, currency, unit);

  return price === undefined
    ? undefined
    : new Decimal(price).mul(1_000).toNumber();
}

function parsePricing(model: ApiModel): ModelRecord["pricing"] {
  if (model.id.startsWith("auto-model")) {
    return undefined;
  }

  const { currency, unit } = model.pricing ?? {};

  return compactObject({
    input: usualPrice(
      model,
      "prompt",
      parseTokenPrice(model.pricing?.prompt, currency, unit),
    ),
    output: usualPrice(
      model,
      "completion",
      parseTokenPrice(model.pricing?.completion, currency, unit),
    ),
    cache_read: usualPrice(
      model,
      "cache_read",
      parsePer1kTokenPrice(
        model.pricing?.cacheReadInputPer1kTokens,
        currency,
        unit,
      ),
    ),
    cache_write: usualPrice(
      model,
      "cache_write",
      parsePer1kTokenPrice(
        model.pricing?.cacheWriteInputPer1kTokens,
        currency,
        unit,
      ),
    ),
    input_audio: parseTokenPrice(model.pricing?.audio_input, currency, unit),
  });
}

function toModelRecord(model: ApiModel): ModelRecord {
  const input = filterModalities([
    ...(model.architecture?.input_modalities ?? []),
    ...(model.capabilities?.pdf_upload ? ["file"] : []),
  ]);
  const output = filterModalities(
    model.architecture?.output_modalities?.map((modality) =>
      audioModalities.has(modality) ? "audio" : modality,
    ),
  );

  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    open_weights: model.open_weights ?? undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: model.capabilities?.reasoning ?? undefined,
      tool_call: model.capabilities?.tool_calling ?? undefined,
      structured_output: model.capabilities?.structured_output ?? undefined,
      temperature: supportsTemperature(model),
    }),
    pricing: parsePricing(model),
    limit: compactObject({
      context: integerGreaterThanZero(model.context_length),
      output: statedOutputLimit(model),
    }),
    modalities: compactObject({ input, output }),
  });
}

function toTextModelRecord(model: ApiModel): ModelRecord {
  return compactObject({
    ...toModelRecord(model),
    release_date:
      model.created === placeholderCreated
        ? undefined
        : timestampFromUnixSeconds(model.created),
  });
}

async function fetchMediaModels(path: string): Promise<ModelRecord[]> {
  const response = await fetchJson(`${apiBaseUrl}/${path}?detailed=true`, {
    schema: responseSchema,
    label: `NanoGPT ${path} API error`,
  });

  return response.data.map(toModelRecord);
}

async function fetchEmbeddingModels(): Promise<ModelRecord[]> {
  const response = await fetchJson(
    `${apiBaseUrl}/embedding-models?detailed=true`,
    {
      schema: embeddingResponseSchema,
      label: "NanoGPT embedding-models API error",
    },
  );

  return response.data.map((model) => {
    const input = filterModalities(model.input_modalities);

    return compactObject({
      id: model.id,
      name: model.name ?? model.id,
      features: compactObject({ attachment: hasAttachmentSupport(input) }),
      pricing: compactObject({
        input: parseTokenPrice(
          model.pricing?.per_million_tokens,
          model.pricing?.currency,
          "per_million_tokens",
        ),
      }),
      limit: compactObject({
        context: integerGreaterThanZero(model.max_tokens),
      }),
      modalities: compactObject({ input }),
    });
  });
}

export const nanoGptProvider: ProviderDefinition = {
  name: "nano-gpt",
  outputDirectory: "data/providers/nano-gpt/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const [textModels, imageModels, videoModels, audioModels, embeddingModels] =
      await Promise.all([
        fetchJson(`${apiBaseUrl}/models?detailed=true`, {
          schema: responseSchema,
          label: "NanoGPT API error",
        }),
        fetchMediaModels("image-models"),
        fetchMediaModels("video-models"),
        fetchMediaModels("audio-models"),
        fetchEmbeddingModels(),
      ]);

    const models = [
      ...textModels.data
        .filter((model) => model.available !== false)
        .map(toTextModelRecord),
      ...imageModels,
      ...videoModels,
      ...audioModels,
      ...embeddingModels,
    ];

    progress?.tick(`nano-gpt.com/api/v1 (${models.length})`, true);

    return models;
  },
};
