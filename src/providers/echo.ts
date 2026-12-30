import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const chatOutputCap = 128_000;

const pricesSchema = z.object({
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
});

const priceWindowSchema = pricesSchema.extend({
  utc_days: z.array(z.string()).optional(),
  utc_start: z.number().optional(),
  utc_end: z.number().optional(),
  min_prompt_tokens: z.number().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  api_available: z.boolean(),
  api_kind: z.string().nullable(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  top_provider: z.object({
    context_length: z.number().nullish(),
    max_completion_tokens: z.number().nullish(),
  }),
  knowledge_cutoff: z.string().nullish(),
  release_date: z.string().nullish(),
  open_weights: z.boolean().nullish(),
  reasoning: z.object({}).nullish(),
  lifecycle: z.object({ shutdown_date: z.string().nullish() }).nullish(),
  pricing: pricesSchema
    .extend({ overrides: z.array(priceWindowSchema).optional() })
    .optional(),
});

const responseSchema = z.object({
  currency: z.literal("USD"),
  models: z.array(apiModelSchema),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type PriceWindow = z.infer<typeof priceWindowSchema>;

function minutesFromClock(clock: number): number {
  return Math.floor(clock / 100) * 60 + (clock % 100);
}

function weeklyMinutes(window: PriceWindow): number {
  const start = minutesFromClock(window.utc_start ?? 0);
  const end = minutesFromClock(window.utc_end ?? 0);
  const minutesPerDay = end > start ? end - start : end - start + 24 * 60;

  return minutesPerDay * (window.utc_days?.length ?? 7);
}

function longestWindowPrices(windows: PriceWindow[]) {
  const timeWindows = windows.filter(
    (window) =>
      window.min_prompt_tokens === undefined &&
      (window.utc_start !== undefined || window.utc_days !== undefined),
  );
  const byPrice = Map.groupBy(timeWindows, (window) =>
    JSON.stringify(pricesSchema.parse(window)),
  );
  const minutes = (group: PriceWindow[]) =>
    group.reduce((total, window) => total + weeklyMinutes(window), 0);

  return [...byPrice.values()].sort(
    (left, right) => minutes(right) - minutes(left),
  )[0]?.[0];
}

function buildPricing(model: ApiModel): ModelRecord["pricing"] {
  const pricing = {
    ...model.pricing,
    ...longestWindowPrices(model.pricing?.overrides ?? []),
  };

  return compactObject({
    input: pricePerMillion(pricing.prompt),
    output: pricePerMillion(pricing.completion),
    cache_read: pricePerMillion(pricing.input_cache_read),
    cache_write: pricePerMillion(pricing.input_cache_write),
  });
}

function chatOutputLimit(model: ApiModel, context: number | undefined) {
  const output = integerGreaterThanZero(
    model.top_provider.max_completion_tokens,
  );
  const isPlaceholder =
    output !== undefined &&
    context !== undefined &&
    new Decimal(context).mul(0.9).floor().lte(output);

  return output === undefined || isPlaceholder
    ? undefined
    : Math.min(output, chatOutputCap);
}

function isCallable(model: ApiModel, today: string): boolean {
  const shutdownDate = model.lifecycle?.shutdown_date;

  return model.api_available && (!shutdownDate || shutdownDate >= today);
}

function buildRecord(model: ApiModel): ModelRecord {
  const isChat = model.api_kind === "chat.completions";
  const context =
    integerGreaterThanZero(model.top_provider.context_length) ??
    integerGreaterThanZero(model.context_length);

  return compactObject({
    id: model.id,
    name: model.name,
    knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
    release_date: timestampFromDateInput(model.release_date),
    open_weights: model.open_weights ?? undefined,
    features: compactObject({
      attachment: false,
      reasoning: model.reasoning ? true : undefined,
      tool_call: isChat ? false : undefined,
      temperature: isChat ? false : undefined,
    }),
    pricing: buildPricing(model),
    limit: compactObject({
      context,
      input: integerGreaterThanZero(model.max_input_tokens),
      output: isChat ? chatOutputLimit(model, context) : undefined,
    }),
    modalities: compactObject({
      input: ["text" as const],
      output: isChat ? ["text" as const] : undefined,
    }),
  });
}

export const echoProvider: ProviderDefinition = {
  name: "echo",
  outputDirectory: "data/providers/echo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://app.tracerml.ai/v1/sbrain/public/model-library",
      { schema: responseSchema, label: "Tracer model library API error" },
    );
    const today = new Date().toISOString().slice(0, 10);
    const models = response.models.filter((model) => isCallable(model, today));

    if (models.length === 0) {
      throw new Error("Tracer model library returned no callable models");
    }

    progress?.tick(
      `app.tracerml.ai/v1/sbrain/public/model-library (${models.length})`,
      true,
    );

    return models.map(buildRecord);
  },
};
