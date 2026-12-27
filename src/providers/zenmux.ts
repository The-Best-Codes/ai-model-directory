import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAttachmentSource,
  mergeModelLists,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingEntrySchema = z.object({
  value: z.number(),
  unit: z.string(),
  currency: z.string().optional(),
});

const pricingsSchema = z
  .object({
    prompt: z.array(pricingEntrySchema).optional(),
    completion: z.array(pricingEntrySchema).optional(),
    input_cache_read: z.array(pricingEntrySchema).optional(),
    input_cache_write: z.array(pricingEntrySchema).optional(),
    input_cache_write_5_min: z.array(pricingEntrySchema).optional(),
    internal_reasoning: z.array(pricingEntrySchema).optional(),
    audio_input: z.array(pricingEntrySchema).optional(),
    audio: z.array(pricingEntrySchema).optional(),
  })
  .nullish();

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().optional(),
  created: z.number().optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  context_length: z.number().nullish(),
  max_tokens: z.number().nullish(),
  capabilities: z
    .object({
      reasoning: z.boolean().optional(),
    })
    .optional(),
  pricings: pricingsSchema,
});

const googleModelSchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  publish_time: z.string().nullish(),
  inputModalities: z.array(z.string()).optional(),
  outputModalities: z.array(z.string()).optional(),
  inputTokenLimit: z.number().nullish(),
  outputTokenLimit: z.number().nullish(),
  thinking: z.boolean().nullish(),
  pricings: pricingsSchema,
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });
const googleResponseSchema = z.object({
  models: z.array(googleModelSchema).min(1),
});

const placeholderOutputShare = new Decimal("0.9");

const schemaModalities = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

function pickLowestPerMillion(
  entries: z.infer<typeof pricingEntrySchema>[] | undefined,
): number | undefined {
  if (!entries || entries.length === 0) {
    return undefined;
  }

  const values = entries
    .filter((entry) => entry.unit === "perMTokens")
    .map((entry) => entry.value)
    .filter((value) => Number.isFinite(value) && value >= 0);

  if (values.length === 0) {
    return undefined;
  }

  return Math.min(...values);
}

function parseOutputModalities(
  values: string[] | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => schemaModalities.get(value) ?? value),
  );
}

function parsePricing(pricings: z.infer<typeof pricingsSchema>) {
  return compactObject({
    input: pickLowestPerMillion(pricings?.prompt),
    output: pickLowestPerMillion(pricings?.completion),
    reasoning: pickLowestPerMillion(pricings?.internal_reasoning),
    cache_read: pickLowestPerMillion(pricings?.input_cache_read),
    cache_write:
      pickLowestPerMillion(pricings?.input_cache_write) ??
      pickLowestPerMillion(pricings?.input_cache_write_5_min),
    input_audio: pickLowestPerMillion(pricings?.audio_input),
    output_audio: pickLowestPerMillion(pricings?.audio),
  });
}

function parseLimit(
  contextLength: number | null | undefined,
  maxTokens: number | null | undefined,
) {
  const context = integerGreaterThanZero(contextLength);
  const output = integerGreaterThanZero(maxTokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    placeholderOutputShare.mul(context).floor().lte(output);

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

function parseApiModel(model: z.infer<typeof apiModelSchema>): ModelRecord {
  const output = parseOutputModalities(model.output_modalities);

  return compactObject({
    id: model.id,
    name: model.display_name ?? model.id,
    release_date: timestampFromUnixSeconds(model.created),
    features: compactObject({
      attachment: hasAttachmentSource(model.input_modalities),
      reasoning: model.capabilities?.reasoning,
    }),
    pricing: parsePricing(model.pricings),
    limit: output?.includes("video")
      ? undefined
      : parseLimit(model.context_length, model.max_tokens),
    modalities: compactObject({
      input: filterModalities(model.input_modalities),
      output,
    }),
  });
}

function parseGoogleModel(
  model: z.infer<typeof googleModelSchema>,
): ModelRecord {
  const output = parseOutputModalities(model.outputModalities);

  return compactObject({
    id: model.name,
    name: model.displayName ?? model.name,
    release_date: timestampFromDateInput(model.publish_time),
    features: compactObject({
      attachment: hasAttachmentSource(model.inputModalities),
      reasoning: model.thinking ?? undefined,
    }),
    pricing: parsePricing(model.pricings),
    limit: output?.includes("text")
      ? parseLimit(model.inputTokenLimit, model.outputTokenLimit)
      : undefined,
    modalities: compactObject({
      input: filterModalities(model.inputModalities),
      output,
    }),
  });
}

export const zenmuxProvider: ProviderDefinition = {
  name: "zenmux",
  outputDirectory: "data/providers/zenmux/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const [response, googleResponse] = await Promise.all([
      fetchJson("https://zenmux.ai/api/v1/models", {
        schema: responseSchema,
        label: "ZenMux API error",
      }),
      fetchJson("https://zenmux.ai/api/vertex-ai/v1beta/models", {
        schema: googleResponseSchema,
        label: "ZenMux Google API error",
      }),
    ]);

    progress?.tick(`zenmux.ai/api/v1/models (${response.data.length})`, true);
    progress?.tick(
      `zenmux.ai/api/vertex-ai/v1beta/models (${googleResponse.models.length})`,
      true,
    );

    return mergeModelLists(
      response.data.map(parseApiModel),
      googleResponse.models.map(parseGoogleModel),
    );
  },
};
