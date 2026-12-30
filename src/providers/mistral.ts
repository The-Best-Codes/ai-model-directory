import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  normalizeModelId,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiCapabilitiesSchema = z.object({
  completion_chat: z.boolean().default(false),
  function_calling: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  completion_fim: z.boolean().default(false),
  fine_tuning: z.boolean().default(false),
  vision: z.boolean().default(false),
  ocr: z.boolean().default(false),
  classification: z.boolean().default(false),
  moderation: z.boolean().default(false),
  audio: z.boolean().default(false),
  audio_transcription: z.boolean().default(false),
  audio_transcription_realtime: z.boolean().default(false),
  audio_speech: z.boolean().default(false),
});

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  name: z.string().nullish(),
  aliases: z.array(z.string()).default([]),
  max_context_length: z.number().nullable().optional(),
  default_model_temperature: z.number().nullable().optional(),
  capabilities: apiCapabilitiesSchema,
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type PricingMetadata = Omit<ModelRecord, "id">;

const catalogModelSchema = z.object({
  id: z.number(),
  name: z.string(),
  modelIds: z.array(z.string()),
  aliases: z.array(z.string()).nullish(),
  releasedAt: z.string().nullish(),
  retiredAt: z.string().nullish(),
  replacedBy: z
    .union([z.number(), z.object({ id: z.number() }).transform(({ id }) => id)])
    .nullish(),
  inputs: z.array(z.string()).nullish(),
  outputs: z.array(z.string()).nullish(),
  contextWindow: z.number().nullish(),
  licence: z.unknown(),
  weights: z.array(z.unknown()).nullish(),
  features: z.array(z.string()).nullish(),
  maxOutputTokens: z.number().nullish(),
  pricing: z
    .array(
      z.object({
        direction: z.string(),
        priceUsd: z.number().nullish(),
        unit: z.string().nullish(),
      }),
    )
    .nullish(),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

const openLicences = new Set([
  "open",
  "apache-20",
  "modified-mit",
  "cc-by-nc-40",
  "mistral-ecosystem-open-weight",
]);

const pricingDirections: Record<
  string,
  keyof NonNullable<ModelRecord["pricing"]>
> = {
  input: "input",
  inputCached: "cache_read",
  output: "output",
};

function objectAt(text: string, start: number): unknown {
  let depth = 0;
  let quoted = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }

    if (character === '"') {
      quoted = !quoted;
      continue;
    }

    if (quoted) continue;
    if (character === "{") depth += 1;

    if (character === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, index + 1));
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}

function hasOpenWeights(model: CatalogModel): boolean | undefined {
  const licence = z.object({ slug: z.string() }).safeParse(model.licence);
  const downloadable = (model.weights ?? []).some(
    (entry) =>
      z.object({ available: z.boolean() }).safeParse(entry).data?.available,
  );

  return (licence.success && openLicences.has(licence.data.slug)) ||
    downloadable
    ? true
    : undefined;
}

function isRetired(model: CatalogModel, now: Date): boolean {
  return Boolean(model.retiredAt) && new Date(model.retiredAt ?? "") <= now;
}

function servedModel(
  model: CatalogModel,
  modelsById: Map<number, CatalogModel>,
  now: Date,
): CatalogModel {
  const visited = new Set<number>();
  let current = model;

  while (isRetired(current, now) && !visited.has(current.id)) {
    visited.add(current.id);
    current = modelsById.get(current.replacedBy ?? -1) ?? current;
  }

  return current;
}

function catalogModalities(
  values: string[] | null | undefined,
): ModelModality[] | undefined {
  return filterModalities(
    values?.map((value) => (value === "document" ? "file" : value)),
  );
}

function catalogMetadata(
  model: CatalogModel,
  cachedInputShare: Decimal | undefined,
): PricingMetadata {
  const pricing: NonNullable<ModelRecord["pricing"]> = {};

  for (const entry of model.pricing ?? []) {
    const key = pricingDirections[entry.direction];

    if (key && entry.unit === "/M Tokens") {
      pricing[key] = nonNegativeNumber(entry.priceUsd ?? undefined);
    }
  }

  const features = model.features ?? [];
  const input = catalogModalities(model.inputs);

  if (
    cachedInputShare &&
    pricing.input !== undefined &&
    pricing.cache_read === undefined &&
    features.includes("chat-completions")
  ) {
    pricing.cache_read = cachedInputShare.mul(pricing.input).toNumber();
  }

  return compactObject({
    name: model.name,
    open_weights: hasOpenWeights(model),
    release_date: timestampFromDateInput(model.releasedAt),
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: model.outputs?.includes("reasoning") ? true : undefined,
      structured_output: features.includes("structured-outputs")
        ? true
        : undefined,
      tool_call: features.includes("function-calling") ? true : undefined,
    }),
    pricing: Object.keys(compactObject(pricing)).length
      ? compactObject(pricing)
      : undefined,
    limit: compactObject({
      context: integerGreaterThanZero(model.contextWindow),
      output: integerGreaterThanZero(model.maxOutputTokens),
    }),
    modalities: compactObject({
      input,
      output: catalogModalities(model.outputs),
    }),
  });
}

export function parseCachedInputShare(markdown: string): Decimal | undefined {
  const percentage = markdown.match(
    /billed at (\d+(?:\.\d+)?)% of the model's standard input token price/,
  )?.[1];

  return percentage ? new Decimal(percentage).div(100) : undefined;
}

export function parseCatalogPage(
  html: string,
  cachedInputShare?: Decimal,
  now = new Date(),
): { metadata: Map<string, PricingMetadata>; callableIds: string[][] } {
  const $ = cheerio.load(html);
  const payload = $("script")
    .toArray()
    .flatMap((script) => {
      const match = $(script)
        .text()
        .match(/self\.__next_f\.push\(\[1,("[\s\S]*")\]\)/)?.[1];
      try {
        return match ? [JSON.parse(match) as string] : [];
      } catch {
        return [];
      }
    })
    .join("");
  const models: CatalogModel[] = [];

  for (const match of payload.matchAll(/\{"id":\d+,"slug":"/g)) {
    const parsed = catalogModelSchema.safeParse(objectAt(payload, match.index));

    if (parsed.success) models.push(parsed.data);
  }

  const modelsById = new Map(models.map((model) => [model.id, model]));
  const callableIds = [...modelsById.values()]
    .filter((model) => model.pricing?.length && !isRetired(model, now))
    .map((model) => model.modelIds);
  const result = new Map<string, PricingMetadata>();

  for (const keys of [
    (model: CatalogModel) => model.modelIds,
    (model: CatalogModel) => model.aliases ?? [],
  ]) {
    for (const model of models) {
      const metadata = catalogMetadata(
        servedModel(model, modelsById, now),
        cachedInputShare,
      );

      for (const key of keys(model)) {
        if (!result.has(key)) result.set(key, metadata);
      }
    }
  }

  return { metadata: result, callableIds };
}

async function fetchCatalog(): Promise<ReturnType<typeof parseCatalogPage>> {
  const [html, caching] = await Promise.all([
    fetchText("https://docs.mistral.ai/models", {
      label: "Mistral models docs error",
    }),
    fetchText(
      "https://docs.mistral.ai/inference/conversations/advanced/prompt-caching.md",
      { label: "Mistral prompt caching docs error" },
    ),
  ]);
  const catalog = parseCatalogPage(html, parseCachedInputShare(caching));

  if (catalog.metadata.size === 0) {
    throw new Error("Mistral models docs contained no model catalog");
  }

  return catalog;
}

function pickPricingMetadata(
  model: z.infer<typeof apiModelSchema>,
  pricing: Map<string, PricingMetadata>,
): PricingMetadata | undefined {
  const exact = pricing.get(model.id);

  if (exact) {
    return exact;
  }

  for (const key of model.aliases) {
    const match = pricing.get(key);

    if (match) {
      return match;
    }
  }

  return model.name ? pricing.get(model.name) : undefined;
}

function orderedModalities(
  values: Set<ModelModality>,
): ModelModality[] | undefined {
  if (values.size === 0) {
    return undefined;
  }

  return ["text", "image", "audio", "video", "file"].filter(
    (entry): entry is ModelModality => values.has(entry as ModelModality),
  );
}

function buildModalities(
  model: z.infer<typeof apiModelSchema>,
): ModelRecord["modalities"] | undefined {
  const input = new Set<ModelModality>();
  const output = new Set<ModelModality>();
  const { capabilities } = model;
  const lowerId = model.id.toLowerCase();

  if (
    capabilities.completion_chat ||
    capabilities.function_calling ||
    capabilities.reasoning ||
    capabilities.completion_fim ||
    capabilities.classification ||
    capabilities.moderation ||
    lowerId.includes("embed")
  ) {
    input.add("text");
  }

  if (
    capabilities.completion_chat ||
    capabilities.function_calling ||
    capabilities.reasoning ||
    capabilities.completion_fim ||
    capabilities.classification ||
    capabilities.moderation
  ) {
    output.add("text");
  }

  if (capabilities.vision) {
    input.add("image");
  }

  if (capabilities.ocr || lowerId.includes("ocr")) {
    input.add("image");
    input.add("file");
    output.add("text");
  }

  if (
    capabilities.audio ||
    capabilities.audio_transcription ||
    capabilities.audio_transcription_realtime
  ) {
    input.add("audio");
  }

  if (capabilities.audio_speech) {
    input.add("text");
    output.add("audio");
  }

  if (
    capabilities.audio_transcription ||
    capabilities.audio_transcription_realtime
  ) {
    output.add("text");
  }

  return compactObject({
    input: orderedModalities(input),
    output: orderedModalities(output),
  });
}

function dedupeModels(models: ModelRecord[]): ModelRecord[] {
  const uniqueById = new Map<string, ModelRecord>();

  for (const model of models) {
    uniqueById.set(model.id, model);
  }

  const byDirectory = new Map<string, ModelRecord>();

  for (const model of uniqueById.values()) {
    const directoryName = normalizeModelId(model.id);
    const existing = byDirectory.get(directoryName);

    if (!existing) {
      byDirectory.set(directoryName, model);
      continue;
    }

    const existingIsNormalized = existing.id === directoryName;
    const currentIsNormalized = model.id === directoryName;

    if (!existingIsNormalized && currentIsNormalized) {
      byDirectory.set(directoryName, model);
    }
  }

  return [...byDirectory.values()];
}

export const mistralProvider: ProviderDefinition = {
  name: "mistral",
  outputDirectory: "data/providers/mistral/models",
  async fetchModels(progress) {
    const apiKey = process.env.MISTRAL_API_KEY;

    if (!apiKey) {
      throw new Error("MISTRAL_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 2);

    const [response, { metadata: pricing, callableIds }] = await Promise.all([
      fetchJson("https://api.mistral.ai/v1/models", {
        schema: responseSchema,
        headers: withBearerToken(apiKey),
        label: "Mistral API error",
      }),
      fetchCatalog(),
    ]);

    progress?.tick(`api.mistral.ai/v1/models (${response.data.length})`, true);
    progress?.tick(`docs.mistral.ai/models (${pricing.size})`, true);

    if (response.data.length === 0) {
      throw new Error("Mistral API returned no models");
    }

    const models: ModelRecord[] = response.data.map((model) => {
      const metadata = pickPricingMetadata(model, pricing);
      const modalities = {
        ...buildModalities(model),
        ...metadata?.modalities,
      };
      const hasAttachments =
        modalities?.input?.some((modality) => modality !== "text") ?? false;

      return compactObject({
        id: model.id,
        name: metadata?.name ?? model.name ?? undefined,
        open_weights: metadata?.open_weights,
        release_date: metadata?.release_date,
        features: compactObject({
          ...metadata?.features,
          attachment: hasAttachments,
          reasoning: model.capabilities.reasoning,
          tool_call: model.capabilities.function_calling,
          temperature:
            model.default_model_temperature !== null &&
            model.default_model_temperature !== undefined,
        }),
        pricing: metadata?.pricing,
        limit: compactObject({
          context:
            integerGreaterThanZero(model.max_context_length) ??
            metadata?.limit?.context,
          output: metadata?.limit?.output,
        }),
        modalities,
      });
    });

    const listedIds = new Set(models.map((model) => model.id));
    const documentedModels = callableIds
      .filter((ids) => !ids.some((id) => listedIds.has(id)))
      .flat()
      .map((id) => ({ id, ...pricing.get(id) }));

    return dedupeModels([...models, ...documentedModels]);
  },
};
