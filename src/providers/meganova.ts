import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  hasAnyString,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      tags: z.array(z.string()),
      created: z.number().nullish(),
      context_length: z.number().nullish(),
      hugging_face_id: z.string().nullish(),
      architecture: z.object({
        input_modalities: z.array(z.string()),
        output_modalities: z.array(z.string()),
      }),
      capabilities: z.object({ function_calling: z.boolean() }),
      top_provider: z.object({
        context_length: z.number().nullish(),
        max_completion_tokens: z.number().nullish(),
      }),
      limits: z.object({ max_completion_tokens: z.number().nullish() }),
      supported_parameters: z.array(z.string()),
      pricing: z.object({
        audio_per_minute: z.union([z.string(), z.number()]).nullish(),
        prompt: z.union([z.string(), z.number()]).nullish(),
        completion: z.union([z.string(), z.number()]).nullish(),
        input_cache_read: z.union([z.string(), z.number()]).nullish(),
        input_cache_write: z.union([z.string(), z.number()]).nullish(),
        internal_reasoning: z.union([z.string(), z.number()]).nullish(),
      }),
    }),
  ),
});

const catalogSchema = z.object({
  data: z.object({
    models: z
      .array(
        z.object({
          model_name: z.string(),
          huggingface_url: z.string().nullish(),
          input_price: z.number().nullish(),
          output_price: z.number().nullish(),
        }),
      )
      .min(1),
  }),
});

const modelsUrl = "https://api.meganova.ai/v1/models";
const catalogUrl = "https://api.meganova.ai/api/v1/serverless/models";
const bulkImportSize = 10;
const placeholderOutputShare = new Decimal("0.9");

const tagInputModalities: Record<string, string> = {
  image_to_image: "image",
  image_to_video: "image",
  video_to_video: "video",
  reference_to_video: "video",
  realtime: "audio",
};

function outputModalities(tags: string[], stated: string[]): string[] {
  if (tags.includes("text_to_speech")) return ["audio"];
  if (tags.includes("realtime")) return [...stated, "audio"];
  return stated;
}

function perMillion(
  value: string | number | null | undefined,
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}
export const meganovaProvider: ProviderDefinition = {
  name: "meganova",
  outputDirectory: "data/providers/meganova/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);
    const [response, catalog] = await Promise.all([
      fetchJson(modelsUrl, {
        schema: responseSchema,
        label: "meganova models API error",
      }),
      fetchJson(catalogUrl, {
        schema: catalogSchema,
        label: "meganova catalog API error",
      }),
    ]);
    progress?.tick(`${modelsUrl} (${response.data.length})`, true);
    progress?.tick(`${catalogUrl} (${catalog.data.models.length})`, true);

    const catalogById = new Map(
      catalog.data.models.map((model) => [model.model_name, model]),
    );
    const models = [
      ...new Map(response.data.map((model) => [model.id, model])).values(),
    ].filter((model) => !model.tags.includes("web_search"));
    const createdCounts = new Map<number, number>();
    for (const { created } of models) {
      if (created)
        createdCounts.set(created, (createdCounts.get(created) ?? 0) + 1);
    }

    return models.map((model) => {
      const listed = catalogById.get(model.id);
      const input = filterModalities([
        ...model.architecture.input_modalities,
        ...model.tags.flatMap((tag) => tagInputModalities[tag] ?? []),
      ]);
      const output = filterModalities(
        outputModalities(model.tags, model.architecture.output_modalities),
      );
      const chat = input?.includes("text") && output?.includes("text");
      const tokenPricedImage =
        output?.includes("image") && model.id.startsWith("gemini/");
      const tokenPriced =
        tokenPricedImage ||
        (!perMillion(model.pricing.audio_per_minute) &&
          output?.some((modality) => ["text", "audio"].includes(modality))) ||
        model.architecture.output_modalities.some((modality) =>
          ["embedding", "rerank"].includes(modality),
        );
      const inputPrice =
        listed?.input_price ?? perMillion(model.pricing.prompt);
      const context = integerGreaterThanZero(
        model.top_provider.context_length ?? model.context_length,
      );
      const maxOutput = integerGreaterThanZero(
        model.top_provider.max_completion_tokens ??
          model.limits.max_completion_tokens,
      );
      return compactObject({
        id: model.id,
        name: model.name,
        release_date:
          (createdCounts.get(model.created ?? 0) ?? 0) < bulkImportSize
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        open_weights:
          model.hugging_face_id || listed?.huggingface_url ? true : undefined,
        limit: compactObject({
          context,
          output:
            context &&
            maxOutput &&
            placeholderOutputShare.mul(context).lte(maxOutput)
              ? undefined
              : maxOutput,
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning:
            chat && hasAnyString(model.supported_parameters, "reasoning_effort")
              ? true
              : undefined,
          tool_call: model.capabilities.function_calling,
          structured_output:
            chat &&
            hasAnyString(
              model.supported_parameters,
              "response_format",
              "structured_outputs",
            )
              ? true
              : undefined,
          temperature: chat
            ? hasAnyString(model.supported_parameters, "temperature")
            : undefined,
        }),
        pricing: tokenPriced
          ? compactObject({
              input: tokenPricedImage && !inputPrice ? undefined : inputPrice,
              output:
                listed?.output_price ?? perMillion(model.pricing.completion),
              cache_read: perMillion(model.pricing.input_cache_read),
              cache_write: perMillion(model.pricing.input_cache_write),
              reasoning:
                perMillion(model.pricing.internal_reasoning) || undefined,
            })
          : undefined,
      });
    });
  },
};
