import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const chatEndpoints = new Set(["/v1/chat/completions", "/v1/responses"]);
const placeholderOutputShare = 0.9;
const maxCacheWriteMultiple = 1.5;

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  context_length: z.number(),
  architecture: z.object({
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
  }),
  pricing: z.object({
    prompt: z.string(),
    completion: z.string(),
    audio: z.string().optional(),
    output_audio: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    input_cache_write_5m: z.string().optional(),
  }),
  top_provider: z.object({
    max_completion_tokens: z.number().nullable(),
  }),
  supported_parameters: z.array(z.string()).optional(),
  supported_endpoints: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type Pricing = NonNullable<ModelRecord["pricing"]>;
type CatalogEntry = { pricing: Pricing; releaseDate: string | undefined };

function withoutStorageCacheWrite(pricing: Pricing): Pricing {
  const { cache_write, ...rest } = pricing;
  const isWritePrice =
    cache_write !== undefined &&
    rest.input !== undefined &&
    cache_write >= rest.input &&
    new Decimal(rest.input).mul(maxCacheWriteMultiple).gte(cache_write);

  return isWritePrice ? pricing : rest;
}

function chargedPricing(line: string): Pricing {
  const prices = new Map<string, number>();

  for (const [index, segment] of line.split("; ").entries()) {
    const [label, route] = segment.split(": ").reverse();

    if (index > 0 && route !== undefined) {
      break;
    }

    const match = label!.match(/^([^$]+) \$([\d.,]+) per 1M tokens/);

    if (match) {
      prices.set(
        match[1]!,
        new Decimal(match[2]!.replaceAll(",", "")).toNumber(),
      );
    }
  }

  return withoutStorageCacheWrite(
    compactObject({
      input: prices.get("Input"),
      output: prices.get("Output"),
      cache_read: prices.get("Cache read"),
      cache_write:
        prices.get("Cache write (5 min)") ?? prices.get("Cache write"),
      input_audio: prices.get("Audio input"),
      output_audio: prices.get("Audio output"),
    }),
  );
}

function listPricing(model: ApiModel): Pricing {
  const { pricing } = model;
  const price = (value: string | undefined) =>
    pricePerMillion(value) || undefined;

  return withoutStorageCacheWrite(
    compactObject({
      input: price(pricing.prompt),
      output: price(pricing.completion),
      cache_read: price(pricing.input_cache_read),
      cache_write: price(
        pricing.input_cache_write_5m ?? pricing.input_cache_write,
      ),
      input_audio: price(pricing.audio),
      output_audio: price(pricing.output_audio),
    }),
  );
}

function parseCatalog(text: string): Map<string, CatalogEntry> {
  const catalog = new Map<string, CatalogEntry>();

  for (const section of text.split(/\n(?=## )/)) {
    const id = section.match(/^- Model ID: `([^`]+)`/m)?.[1];
    const pricing = section.match(/^- Pricing[^:]*: (.+)$/m)?.[1];

    if (id && pricing) {
      catalog.set(id, {
        pricing: chargedPricing(pricing),
        releaseDate: timestampFromDateInput(
          section.match(/^- Released: (\d{4}-\d{2}-\d{2})$/m)?.[1],
        ),
      });
    }
  }

  if (![...catalog.values()].some(({ pricing }) => pricing.input)) {
    throw new Error("Ofox catalog error: no model prices found");
  }

  return catalog;
}

function isChatModel(model: ApiModel): boolean {
  return (
    model.architecture.output_modalities.includes("text") &&
    (model.supported_endpoints?.some((path) => chatEndpoints.has(path)) ??
      false)
  );
}

function buildLimit(model: ApiModel, pricing: Pricing): ModelRecord["limit"] {
  if (pricing.input === undefined) {
    return undefined;
  }

  const context = integerGreaterThanZero(model.context_length);
  const output = integerGreaterThanZero(
    model.top_provider.max_completion_tokens,
  );
  const isPlaceholder =
    !isChatModel(model) &&
    context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul(placeholderOutputShare).lte(output);

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

export const ofoxProvider: ProviderDefinition = {
  name: "ofox",
  outputDirectory: "data/providers/ofox/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.ofox.ai/v1/models", {
      schema: responseSchema,
      label: "Ofox API error",
    });

    progress?.tick(`api.ofox.ai/v1/models (${response.data.length})`, true);

    const catalog = parseCatalog(
      await fetchText("https://ofox.ai/llms-full.txt", {
        label: "Ofox catalog error",
      }),
    );

    progress?.tick(`ofox.ai/llms-full.txt (${catalog.size})`, true);

    return response.data.map((model) => {
      const entry = catalog.get(model.id);
      const pricing = entry?.pricing ?? listPricing(model);
      const isChat = isChatModel(model);
      const supports = (parameter: string) =>
        model.supported_parameters?.includes(parameter) ||
        (isChat ? undefined : false);

      return compactObject({
        id: model.id,
        name: model.name,
        release_date: entry?.releaseDate,
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture.input_modalities),
          reasoning: supports("reasoning"),
          tool_call: supports("tools"),
          structured_output: isChat ? supports("response_format") : undefined,
        }),
        pricing,
        limit: buildLimit(model, pricing),
        modalities: compactObject({
          input: filterModalities(model.architecture.input_modalities),
          output: filterModalities(model.architecture.output_modalities),
        }),
      });
    });
  },
};
