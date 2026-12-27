import { z } from "zod";

import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogUrl = "https://api.digitalocean.com/v2/gen-ai/models/catalog";

const docsUrl = "https://docs.digitalocean.com/products/inference/details";

const chatTypes = new Set(["reasoning", "chat", "coding"]);

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] }
> = {
  embedding: { input: ["text"] },
  reranking: { input: ["text"] },
  decisions: { input: ["text"] },
  image: { input: ["text"], output: ["image"] },
  video: { input: ["text"], output: ["video"] },
};

const apiModelSchema = z.object({
  model_id: z.string(),
  name: z.string().nullish(),
  type: z.string(),
  context_window: z.string().nullish(),
  max_output_tokens: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  availability: z.array(z.string()),
  pricing: z
    .object({
      input_price_per_million: z.number().nullish(),
      output_price_per_million: z.number().nullish(),
      cache_read_input_price_per_million: z.number().nullish(),
      text_input_price_per_million: z.number().nullish(),
      text_cache_read_input_price_per_million: z.number().nullish(),
    })
    .nullish(),
  created_at: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({
  data: z.array(apiModelSchema),
  meta: z.object({ total: z.number() }),
});

function tokenCount(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : integerGreaterThanZero(Number(value));
}

function outputTokenCount(value: string | null | undefined) {
  const count = tokenCount(value);
  return count === 1 ? undefined : count;
}

function modalities(model: ApiModel): ModelRecord["modalities"] {
  const base = chatTypes.has(model.type)
    ? { input: ["text" as const], output: ["text" as const] }
    : hasAnyString(model.capabilities, "text_to_speech")
      ? { input: ["text" as const], output: ["audio" as const] }
      : modalitiesByType[model.type];

  if (!base) {
    return undefined;
  }

  const input: ModelModality[] = [...base.input];

  if (hasAnyString(model.capabilities, "vision")) {
    input.push("image");
  }

  if (hasAnyString(model.capabilities, "video_understanding")) {
    input.push("video");
  }

  return { ...base, input };
}

function parseCacheWritePrices(text: string) {
  const prices = new Map<string, number>();

  for (const [name, price] of markdownTables(text).flat()) {
    const baseTierCacheWrite = price?.match(
      /^[^:]*Standard[^:]*:[^:]*Cache write(?: \(5m\))? \$(\d+(?:\.\d+)?)/,
    )?.[1];

    if (name && baseTierCacheWrite) {
      prices.set(name, Number(baseTierCacheWrite));
    }
  }

  return prices;
}

function parseModelDocs(text: string) {
  const namesById = new Map<string, string>();
  const toolCallIds = new Set<string>();

  for (const section of text.split(/^## /m)) {
    const toolCall =
      /models available .* support \[tool \(function\) calling\]/.test(section);

    for (const [header, ...rows] of markdownTables(section)) {
      const nameColumn = header?.indexOf("Model") ?? -1;
      const idColumn = header?.indexOf("Model ID") ?? -1;

      for (const row of rows) {
        const name = row[nameColumn];
        const id = row[idColumn];

        if (name && id) {
          namesById.set(id, name);
          if (toolCall) toolCallIds.add(id);
        }
      }
    }
  }

  const tokenWindows = new Map(
    [
      ...text.matchAll(
        /\]\(https:\/\/huggingface\.co\/([^)]+)\)[^|]*\|[^|]*\|\s*(\d+) tokens\s*\|/g,
      ),
    ].map((match) => [match[1], match[2]]),
  );

  return { namesById, toolCallIds, tokenWindows };
}

export const digitaloceanProvider: ProviderDefinition = {
  name: "digitalocean",
  outputDirectory: "data/providers/digitalocean/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(catalogUrl, {
      schema: responseSchema,
      label: "DigitalOcean catalog API error",
    });

    if (response.data.length < response.meta.total) {
      throw new Error("DigitalOcean catalog API returned a partial list");
    }

    const models = response.data.filter((model) =>
      model.availability.includes("serverless"),
    );

    if (models.length === 0) {
      throw new Error("DigitalOcean catalog API returned no serverless models");
    }

    progress?.tick(
      `api.digitalocean.com/v2/gen-ai/models/catalog (${models.length})`,
      true,
    );

    const [modelDocs, pricingDocs] = await Promise.all(
      ["models", "pricing"].map(async (page) => {
        const text = await fetchText(`${docsUrl}/${page}/index.html.md`, {
          label: `DigitalOcean ${page} docs error`,
        }).catch(() => "");

        progress?.tick(
          `docs.digitalocean.com/products/inference/details/${page}`,
          text !== "",
        );

        return text;
      }),
    );
    const { namesById, toolCallIds, tokenWindows } = parseModelDocs(
      modelDocs ?? "",
    );
    const cacheWritePrices = parseCacheWritePrices(pricingDocs ?? "");

    return models.map((model) => {
      const pricing = model.pricing;

      return compactObject({
        id: model.model_id,
        name: model.name ?? model.model_id,
        release_date: timestampFromDateInput(model.created_at),
        open_weights: model.hugging_face_id ? true : undefined,
        features: compactObject({
          attachment: hasAnyString(model.capabilities, "vision") || undefined,
          reasoning: hasAnyString(model.capabilities, "reasoning") || undefined,
          tool_call:
            chatTypes.has(model.type) &&
            (hasAnyString(model.capabilities, "tool_calling") ||
              toolCallIds.has(model.model_id))
              ? true
              : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(
            pricing?.text_input_price_per_million ??
              pricing?.input_price_per_million,
          ),
          output: pricePerMillion(pricing?.output_price_per_million),
          cache_read: pricePerMillion(
            pricing?.text_cache_read_input_price_per_million ??
              pricing?.cache_read_input_price_per_million,
          ),
          cache_write: cacheWritePrices.get(
            namesById.get(model.model_id) ?? "",
          ),
        }),
        limit: compactObject({
          context: tokenCount(
            model.context_window ??
              tokenWindows.get(model.hugging_face_id ?? ""),
          ),
          output: outputTokenCount(model.max_output_tokens),
        }),
        modalities: modalities(model),
      });
    });
  },
};
