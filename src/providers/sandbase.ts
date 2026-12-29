import Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelsUrl = "https://api.sandbase.ai/api/models";
const detailConcurrency = 8;

const decimalString = z.string().nullish();

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  display_name: z.string().nullish(),
  type: z.string(),
  enabled: z.boolean(),
  context_length: z.number().nullish(),
  published_at: z.string().nullish(),
  capability_tags: z.array(z.string()),
  model_card: z
    .object({
      prompt_token_price: decimalString,
      completion_token_price: decimalString,
      reasoning_price: decimalString,
      cache_read_multiplier: decimalString,
      cache_write_multiplier: decimalString,
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const detailSchema = z.object({
  data: z.object({
    unified_schema: z
      .object({
        properties: z
          .object({
            max_tokens: z.object({ maximum: z.number().nullish() }).nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const outputModalityByType: Record<string, ModelModality> = {
  llm: "text",
  image: "image",
  video: "video",
  audio: "audio",
  embedding: "text",
};
const nonCallableTags = ["coming-soon", "file-upload"];
const audioInputTags = ["audio_input", "speech-to-text", "forced-alignment"];
const textOutputTags = [
  "speech-to-text",
  "audio-to-text",
  "forced-alignment",
  "lyrics-generation",
  "lyrics-extension",
];
const threeDimensionalOutputPattern = /-to-(3d|motion)$/;
const catalogPricePattern =
  /`([^`\s]+)`; \$[\d.]+ per 1M input tokens, \$[\d.]+ per 1M output tokens(?: \((\d+(?:\.\d+)?)% off list price\))?(?=;|$)/gm;

function decimalPrice(value: string | null | undefined) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gte(0) ? price : undefined;
}

function parsePriceMultipliers(catalog: string): Map<string, Decimal> {
  const multipliers = new Map(
    [...catalog.matchAll(catalogPricePattern)].map(([, id, discount]) => [
      id!,
      new Decimal(100).minus(discount ?? 0).div(100),
    ]),
  );

  if (multipliers.size === 0) {
    throw new Error("SandBase catalog has no token prices");
  }

  return multipliers;
}

function tokenPricing(model: ApiModel, priceMultiplier: Decimal | undefined) {
  const card = model.model_card;
  const listInput = decimalPrice(card?.prompt_token_price);

  if (!card || !listInput || !priceMultiplier) {
    return undefined;
  }

  const discounted = (value: Decimal | undefined) =>
    value?.mul(priceMultiplier).toNumber();
  const cacheRead = decimalPrice(card.cache_read_multiplier);
  const cacheWrite = decimalPrice(card.cache_write_multiplier);

  return compactObject({
    input: discounted(listInput),
    output:
      model.type === "embedding"
        ? undefined
        : discounted(decimalPrice(card.completion_token_price)),
    reasoning: discounted(decimalPrice(card.reasoning_price)),
    cache_read: cacheRead ? discounted(listInput.mul(cacheRead)) : undefined,
    cache_write: cacheWrite ? discounted(listInput.mul(cacheWrite)) : undefined,
  });
}

async function fetchOutputLimit(model: ApiModel): Promise<number | undefined> {
  const { data } = await fetchJson(`${apiModelsUrl}/${model.id}`, {
    schema: detailSchema,
    label: `SandBase API error (${model.name})`,
  });
  const maximum = data.unified_schema?.properties?.max_tokens?.maximum;

  return maximum === model.context_length
    ? undefined
    : integerGreaterThanZero(maximum);
}

function inputModalities(model: ApiModel): ModelModality[] {
  const tags = model.capability_tags;
  const modalities: ModelModality[] = ["text"];

  if (
    hasAnyString(tags, "vision", "reference-to-video") ||
    tags.some((tag) => tag.startsWith("image-to-"))
  ) {
    modalities.push("image");
  }

  if (tags.some((tag) => tag.startsWith("video-to-"))) {
    modalities.push("video");
  }

  if (
    hasAnyString(tags, ...audioInputTags) ||
    tags.some((tag) => tag.startsWith("audio-to-"))
  ) {
    modalities.push("audio");
  }

  if (hasAnyString(tags, "3d-to-3d")) {
    modalities.push("file");
  }

  return modalities;
}

function outputModalities(model: ApiModel): ModelModality[] {
  const tags = model.capability_tags;

  if (tags.some((tag) => threeDimensionalOutputPattern.test(tag))) {
    return ["file"];
  }

  if (hasAnyString(tags, ...textOutputTags)) {
    return hasAnyString(tags, "audio-to-audio") ? ["text", "audio"] : ["text"];
  }

  const modalities = [outputModalityByType[model.type]!];

  if (hasAnyString(tags, "image_output")) {
    modalities.push("image");
  }

  if (hasAnyString(tags, "video_output")) {
    modalities.push("video");
  }

  return modalities;
}

export const sandbaseProvider: ProviderDefinition = {
  name: "sandbase",
  outputDirectory: "data/providers/sandbase/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(apiModelsUrl, {
      schema: responseSchema,
      label: "SandBase API error",
    });

    const models = response.data.filter(
      (model) =>
        model.enabled &&
        model.type in outputModalityByType &&
        !hasAnyString(model.capability_tags, ...nonCallableTags),
    );

    progress?.tick(`api.sandbase.ai/api/models (${models.length})`, true);

    const priceMultipliers = parsePriceMultipliers(
      await fetchText("https://www.sandbase.ai/llms-full.txt", {
        label: "SandBase catalog error",
      }),
    );

    progress?.tick(
      `sandbase.ai/llms-full.txt (${priceMultipliers.size})`,
      true,
    );

    const languageModels = models.filter((model) => model.type === "llm");
    const outputLimits = new Map(
      await mapWithConcurrency(
        languageModels,
        detailConcurrency,
        async (model) => [model.name, await fetchOutputLimit(model)] as const,
      ),
    );

    progress?.tick(
      `api.sandbase.ai/api/models/{id} (${languageModels.length})`,
      true,
    );

    return models.map((model) => {
      const tokenPriced = model.type === "llm" || model.type === "embedding";
      const tags = model.capability_tags;
      const input = inputModalities(model);

      return compactObject({
        id: model.name,
        name: model.display_name ?? model.name,
        release_date: timestampFromDateInput(model.published_at),
        features: hasAnyString(tags, "chat")
          ? {
              attachment: input.length > 1,
              reasoning: hasAnyString(tags, "reasoning"),
              tool_call: hasAnyString(tags, "function_calling"),
              structured_output: hasAnyString(tags, "structured_output"),
            }
          : undefined,
        pricing: tokenPriced
          ? tokenPricing(model, priceMultipliers.get(model.name))
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimits.get(model.name),
        }),
        modalities: {
          input,
          output: outputModalities(model),
        },
      });
    });
  },
};
