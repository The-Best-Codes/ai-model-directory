import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const decimalString = z.string().nullish();

const apiModelSchema = z.object({
  name: z.string(),
  display_name: z.string().nullish(),
  type: z.string(),
  enabled: z.boolean(),
  context_length: z.number().nullish(),
  published_at: z.string().nullish(),
  capability_tags: z.array(z.string()),
  model_card: z.object({
    prompt_token_price: decimalString,
    completion_token_price: decimalString,
    reasoning_price: decimalString,
    cache_read_multiplier: decimalString,
    cache_write_multiplier: decimalString,
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

const outputModalityByType: Record<string, ModelModality> = {
  llm: "text",
  image: "image",
  video: "video",
  audio: "audio",
};

function decimalPrice(value: string | null | undefined) {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }

  const price = new Decimal(value);

  return price.isFinite() && price.gte(0) ? price : undefined;
}

function tokenPricing(model: ApiModel) {
  const card = model.model_card;
  const input = decimalPrice(card.prompt_token_price);

  if (!input) {
    return undefined;
  }

  const cacheRead = decimalPrice(card.cache_read_multiplier);
  const cacheWrite = decimalPrice(card.cache_write_multiplier);

  return compactObject({
    input: input.toNumber(),
    output: decimalPrice(card.completion_token_price)?.toNumber(),
    reasoning: decimalPrice(card.reasoning_price)?.toNumber(),
    cache_read: cacheRead ? input.mul(cacheRead).toNumber() : undefined,
    cache_write: cacheWrite ? input.mul(cacheWrite).toNumber() : undefined,
  });
}

function inputModalities(model: ApiModel): ModelModality[] {
  const tags = model.capability_tags;
  const modalities: ModelModality[] = ["text"];

  if (
    hasAnyString(tags, "vision") ||
    tags.some((tag) => tag.startsWith("image-to-"))
  ) {
    modalities.push("image");
  }

  if (tags.some((tag) => tag.startsWith("video-to-"))) {
    modalities.push("video");
  }

  if (
    tags.some((tag) => tag.startsWith("audio-to-") || tag === "speech-to-text")
  ) {
    modalities.push("audio");
  }

  return modalities;
}

export const sandbaseProvider: ProviderDefinition = {
  name: "sandbase",
  outputDirectory: "data/providers/sandbase/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.sandbase.ai/api/models", {
      schema: responseSchema,
      label: "SandBase API error",
    });

    const models = response.data.filter(
      (model) => model.enabled && model.type in outputModalityByType,
    );

    progress?.tick(`api.sandbase.ai/api/models (${models.length})`, true);

    return models.map((model) => {
      const chat = model.type === "llm";
      const tags = model.capability_tags;
      const input = inputModalities(model);

      return compactObject({
        id: model.name,
        name: model.display_name ?? model.name,
        release_date: timestampFromDateInput(model.published_at),
        features: chat
          ? {
              attachment: input.length > 1,
              reasoning: hasAnyString(tags, "reasoning"),
              tool_call: hasAnyString(tags, "function_calling"),
              structured_output: hasAnyString(tags, "structured_output"),
            }
          : undefined,
        pricing: chat ? tokenPricing(model) : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
        modalities: {
          input,
          output: [outputModalityByType[model.type]!],
        },
      });
    });
  },
};
