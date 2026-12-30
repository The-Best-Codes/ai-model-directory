import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceUnitSchema = z.object({
  name: z.string(),
  content: z.string().nullish(),
  origin: z.string().nullish(),
  phase: z.string().nullish(),
  price: z.number().nonnegative().nullish(),
  per: z.number(),
});

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string(),
  info: z.object({
    name: z.string().nullish(),
    releasedAt: z.string().nullish(),
    cutoffAt: z.string().nullish(),
    contextLength: z.number().nullish(),
    outputMax: z.number().nullish(),
  }),
  modalities: z.object({
    input: z.array(z.string()),
    output: z.array(z.string()),
  }),
  capabilities: z.array(z.string()),
  pricing: z.object({
    currency: z.literal("USD"),
    units: z.array(priceUnitSchema),
    thresholds: z.array(
      z.object({ from: z.number(), units: z.array(priceUnitSchema) }),
    ),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type PriceUnit = z.infer<typeof priceUnitSchema>;

const chatTypes = [
  "openai/chat-completions",
  "anthropic/messages",
  "openai/responses/submit",
];
const imageTypes = new Set([
  "openai/image-generations",
  "openai/image-editing",
]);
const tokenPricedTypes = new Set([
  ...chatTypes,
  ...imageTypes,
  "openai/embeddings",
  "internal/decisions",
  "internal/speech-to-text/submit",
  "realtime/openai-realtime",
  "realtime/gemini-live",
]);
const videoType = "internal/video-generations/submit";
const imageInputIdPattern = /image-to-|edit$/;
const tokensPerQuotedPrice = 1_000_000;
const placeholderOutputShare = 0.9;

function preferredEntry(entries: ApiModel[]) {
  for (const type of chatTypes) {
    const entry = entries.find((candidate) => candidate.type === type);

    if (entry) {
      return entry;
    }
  }

  return entries[0]!;
}

function tokenPrice(
  units: PriceUnit[],
  content: string,
  origin: string,
  phase = "inference",
): number | undefined {
  const unit = units.find(
    (candidate) =>
      candidate.name === "token" &&
      candidate.per === tokensPerQuotedPrice &&
      candidate.content === content &&
      candidate.origin === origin &&
      candidate.phase === phase,
  );

  return unit?.price || undefined;
}

function pricingFromEntry(entry: ApiModel): ModelRecord["pricing"] {
  if (!tokenPricedTypes.has(entry.type)) {
    return undefined;
  }

  const baseTier = entry.pricing.thresholds.find((tier) => tier.from === 0);
  const units = [...(baseTier?.units ?? []), ...entry.pricing.units];
  const outputContent = imageTypes.has(entry.type) ? "image" : "text";

  return compactObject({
    input: tokenPrice(units, "text", "provided"),
    output: tokenPrice(units, outputContent, "generated"),
    reasoning: tokenPrice(units, "text", "generated", "reasoning"),
    cache_read: tokenPrice(units, "text", "cached"),
    cache_write: tokenPrice(units, "text", "cache_write"),
    input_audio: tokenPrice(units, "audio", "provided"),
    output_audio: tokenPrice(units, "audio", "generated"),
  });
}

function limitFromEntry(entry: ApiModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(entry.info.contextLength);
  const output = integerGreaterThanZero(entry.info.outputMax);
  const isPlaceholderOutput =
    context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul(placeholderOutputShare).floor().lte(output);

  return compactObject({
    context,
    output: isPlaceholderOutput ? undefined : output,
  });
}

function acceptsImage(entry: ApiModel): boolean {
  return (
    entry.type !== "openai/image-generations" ||
    imageInputIdPattern.test(entry.id) ||
    entry.pricing.units.some(
      (unit) => unit.content === "image" && unit.origin === "provided",
    )
  );
}

function returnsAudio(entry: ApiModel): boolean {
  const { units } = entry.pricing;

  return (
    !chatTypes.includes(entry.type) ||
    tokenPrice(units, "audio", "provided") === undefined ||
    tokenPrice(units, "audio", "generated") !== undefined
  );
}

function modalitiesFromEntries(entries: ApiModel[]): {
  input?: ModelModality[];
  output?: ModelModality[];
} {
  const input = entries.flatMap((entry) => [
    ...entry.modalities.input
      .filter((modality) => modality !== "image" || acceptsImage(entry))
      .map((modality) => (modality === "document" ? "file" : modality)),
    ...(entry.capabilities.includes("file_input") ? ["file"] : []),
    ...(entry.type === videoType ? ["text"] : []),
  ]);
  const output = entries.flatMap((entry) =>
    entry.modalities.output
      .filter((modality) => modality !== "audio" || returnsAudio(entry))
      .map((modality) => (modality === "document" ? "file" : modality)),
  );

  return compactObject({
    input: filterModalities(input),
    output: filterModalities(output),
  });
}

function featuresFromEntries(
  entries: ApiModel[],
  input: ModelModality[] | undefined,
): ModelRecord["features"] {
  const capabilities = new Set(entries.flatMap((entry) => entry.capabilities));

  return compactObject({
    attachment: hasAttachmentSupport(input) || undefined,
    reasoning: capabilities.has("reasoning") || undefined,
    tool_call: capabilities.has("tools") || undefined,
    structured_output: capabilities.has("structured_output") || undefined,
  });
}

export const aimlapiProvider: ProviderDefinition = {
  name: "aimlapi",
  outputDirectory: "data/providers/aimlapi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.aimlapi.com/v1/models?include=all",
      {
        schema: responseSchema,
        label: "AI/ML API error",
      },
    );

    const entriesById = Map.groupBy(response.data, (model) => model.id);

    progress?.tick(`api.aimlapi.com/v1/models (${entriesById.size})`, true);

    return [...entriesById.values()].map((entries) => {
      const model = preferredEntry(entries);
      const modalities = modalitiesFromEntries(entries);

      return compactObject({
        id: model.id,
        name: model.info.name ?? model.id,
        release_date: timestampFromDateInput(model.info.releasedAt),
        knowledge_cutoff: timestampFromDateInput(model.info.cutoffAt),
        features: featuresFromEntries(entries, modalities.input),
        pricing: pricingFromEntry(model),
        limit: limitFromEntry(model),
        modalities,
      });
    });
  },
};
