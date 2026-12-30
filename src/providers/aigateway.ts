import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderReleaseDate = "2026-05-22";

const placeholderOutputShare = new Decimal("0.9");

const modalityOrder: readonly ModelModality[] = [
  "audio",
  "file",
  "image",
  "text",
  "video",
];

const apiPricingSchema = z
  .object({
    input_per_million: z.number().nullish(),
    output_per_million: z.number().nullish(),
    billing_unit: z.string().nullish(),
  })
  .partial();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  modality: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  tier: z.string().nullish(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  pricing: apiPricingSchema.nullish(),
  is_open_weight: z.boolean().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

type CatalogEntry = {
  releaseDate?: string;
  context?: number;
  output?: number;
  capabilities: string[];
};

const catalogCapabilities: Record<string, string> = {
  reasoning: "reasoning",
  tools: "function_calling",
  vision: "vision",
};

function parseCatalog(text: string): Map<string, CatalogEntry> {
  const entries = new Map<string, CatalogEntry>();

  for (const [, id, details] of text.matchAll(
    /^- (\S+) {2}\[[^\]]+\] {2}(.+)$/gm,
  )) {
    if (!id || !details) continue;

    const releaseDate = details.match(/ released=(\d{4}-\d{2}-\d{2})/)?.[1];

    entries.set(id, {
      releaseDate:
        releaseDate === placeholderReleaseDate ? undefined : releaseDate,
      context: integerGreaterThanZero(Number(details.match(/ ctx=(\d+)/)?.[1])),
      output: integerGreaterThanZero(
        Number(details.match(/ max_out=(\d+)/)?.[1]),
      ),
      capabilities: (details.match(/ caps=\[([^\]]*)\]/)?.[1] ?? "")
        .split(",")
        .flatMap((value) => catalogCapabilities[value] ?? []),
    });
  }

  if (entries.size === 0) {
    throw new Error("AIgateway catalog entries were not found");
  }

  return entries;
}

function buildLimit(model: ApiModel, entry: CatalogEntry | undefined) {
  const context =
    entry?.context ?? integerGreaterThanZero(model.context_window);
  const output = entry
    ? entry.output
    : integerGreaterThanZero(model.max_output_tokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    new Decimal(output).gte(placeholderOutputShare.mul(context));

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

function openWeights(model: ApiModel): boolean | undefined {
  if (model.is_open_weight === false) return false;

  return model.is_open_weight && model.tier === "open-source"
    ? true
    : undefined;
}

function toModalities(
  values: ReadonlySet<string>,
): ModelModality[] | undefined {
  const result = modalityOrder.filter((entry) => values.has(entry));

  return result.length > 0 ? result : undefined;
}

function buildModalities(
  model: ApiModel,
  capabilities: ReadonlySet<string>,
): {
  input?: ModelModality[];
  output?: ModelModality[];
} {
  const input = new Set<string>();
  const output = new Set<string>();

  switch (model.modality) {
    case "image":
      output.add("image");

      if (capabilities.has("text-to-image")) {
        input.add("text");
      }

      if (
        capabilities.has("image-to-image") ||
        capabilities.has("image-editing")
      ) {
        input.add("image");
      }

      break;
    case "video":
      output.add("video");

      if (capabilities.has("text-to-video")) {
        input.add("text");
      }

      if (
        capabilities.has("image-to-video") ||
        capabilities.has("reference-to-video")
      ) {
        input.add("image");
      }

      if (capabilities.has("video-to-video")) {
        input.add("video");
      }

      break;
    case "music":
      output.add("audio");

      if (capabilities.has("text-to-music")) {
        input.add("text");
      }

      if (capabilities.has("audio-to-audio")) {
        input.add("audio");
      }

      break;
    case "3d":
      output.add("file");

      if (capabilities.has("text-to-3d")) {
        input.add("text");
      }

      if (capabilities.has("image-to-3d")) {
        input.add("image");
      }

      break;
    case "stt":
      input.add("audio");
      output.add("text");
      break;
    case "tts":
      input.add("text");
      output.add("audio");
      break;
    case "classification":
      break;
    default:
      input.add("text");
      output.add("text");
      break;
  }

  if (
    model.modality !== "tts" &&
    (capabilities.has("vision") || capabilities.has("ocr"))
  ) {
    input.add("image");
  }

  if (capabilities.has("audio")) {
    input.add("audio");
  }

  return compactObject({
    input: toModalities(input),
    output: toModalities(output),
  });
}

export const aigatewayProvider: ProviderDefinition = {
  name: "aigateway",
  outputDirectory: "data/providers/aigateway/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.aigateway.sh/v1/models", {
      schema: responseSchema,
      label: "AIgateway API error",
    });

    progress?.tick(
      `api.aigateway.sh/v1/models (${response.data.length})`,
      true,
    );

    const catalog = parseCatalog(
      await fetchText("https://aigateway.sh/llms-full.txt", {
        label: "AIgateway catalog error",
      }),
    );

    progress?.tick(`aigateway.sh/llms-full.txt (${catalog.size})`, true);

    return response.data.map((model) => {
      const entry = catalog.get(model.id);
      const capabilities = new Set([
        ...(model.capabilities ?? []),
        ...(entry?.capabilities ?? []),
      ]);
      const modalities = buildModalities(model, capabilities);
      const tokenPricing = model.pricing?.billing_unit === "token";

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromDateInput(entry?.releaseDate),
        open_weights: openWeights(model),
        features: compactObject({
          attachment: hasAttachmentSupport(modalities.input),
          reasoning: capabilities.has("reasoning") ? true : undefined,
          tool_call: capabilities.has("function_calling") ? true : undefined,
        }),
        pricing: compactObject({
          input: tokenPricing
            ? nonNegativeNumber(model.pricing?.input_per_million)
            : undefined,
          output:
            tokenPricing && (model.pricing?.output_per_million ?? 0) > 0
              ? nonNegativeNumber(model.pricing?.output_per_million)
              : undefined,
        }),
        limit: buildLimit(model, entry),
        modalities,
      });
    });
  },
};
