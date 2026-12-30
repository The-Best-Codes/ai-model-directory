import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  context_length: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  supports_tools: z.boolean().nullish(),
  reasoning_efforts: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
    })
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogSchema = z.object({
  models: z.array(
    z.object({
      apiId: z.string(),
      name: z.string().nullish(),
      releaseDate: z.string().nullish(),
      capabilities: z
        .object({
          reasoning: z.boolean().nullish(),
          structuredOutputs: z.boolean().nullish(),
        })
        .nullish(),
    }),
  ),
});

type CatalogModel = z.infer<typeof catalogSchema>["models"][number];

type PageModel = {
  name?: string;
  releaseDate?: string;
  huggingFaceId?: string;
  cacheWritePerToken?: string;
  structuredOutput: boolean;
  temperature?: boolean;
};

async function fetchCatalogModels(): Promise<Map<string, CatalogModel>> {
  const catalog = await fetchJson("https://inference.net/models.json", {
    schema: catalogSchema,
    label: "Inference.net model catalog error",
  });

  return new Map(catalog.models.map((model) => [model.apiId, model]));
}

function parsePageModels(html: string): Map<string, PageModel> {
  const models = new Map<string, PageModel>();

  for (const entry of html.split('{source:"').slice(1)) {
    const stringField = (field: string) =>
      entry.match(new RegExp(`\\b${field}:"([^"]+)"`))?.[1];
    const id = stringField("apiIdentifier");

    if (!id) {
      continue;
    }

    const temperature = entry.match(
      /\btemperature:\$R\[\d+\]=\{disabledReason:(null|")/,
    )?.[1];
    const pricing = entry.match(/\bpricing:\$R\[\d+\]=\{([^}]*)\}/)?.[1];

    models.set(id, {
      name: stringField("name"),
      releaseDate: stringField("releaseDate"),
      huggingFaceId: stringField("huggingFaceId"),
      cacheWritePerToken: pricing?.match(
        /\bcostCacheWrite5mInputPerToken:"([^"]+)"/,
      )?.[1],
      structuredOutput: entry.includes("responseStructuredOutputsSupported:!0"),
      temperature: temperature ? temperature === "null" : undefined,
    });
  }

  return models;
}

async function fetchPageModels(): Promise<Map<string, PageModel>> {
  const html = await fetchText("https://inference.net/models/", {
    label: "Inference.net models page error",
  });
  const models = parsePageModels(html);

  if (models.size === 0) {
    throw new Error("Inference.net models page contained no models");
  }

  return models;
}

export const inferenceProvider: ProviderDefinition = {
  name: "inference",
  outputDirectory: "data/providers/inference/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://api.inference.net/v1/models", {
      schema: responseSchema,
      label: "Inference.net API error",
    });

    progress?.tick(
      `api.inference.net/v1/models (${response.data.length})`,
      true,
    );

    const catalog = await fetchCatalogModels();

    progress?.tick(
      `inference.net/models.json (${catalog.size})`,
      catalog.size > 0,
    );

    const page = await fetchPageModels();

    progress?.tick(`inference.net/models (${page.size})`, page.size > 0);

    return response.data.map((model) => {
      const listed = catalog.get(model.id);
      const details = page.get(model.id);
      const releaseDate = listed?.releaseDate ?? details?.releaseDate;

      return compactObject({
        id: model.id,
        name: listed?.name ?? details?.name ?? model.id,
        release_date: timestampFromDateInput(releaseDate),
        open_weights: details?.huggingFaceId ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning:
            model.reasoning_efforts?.some((effort) => effort !== "none") ||
            listed?.capabilities?.reasoning ||
            undefined,
          tool_call: model.supports_tools ?? undefined,
          structured_output:
            listed?.capabilities?.structuredOutputs ||
            details?.structuredOutput ||
            undefined,
          temperature: details?.temperature,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.prompt),
          output: pricePerMillion(model.pricing?.completion),
          cache_read: pricePerMillion(model.pricing?.input_cache_read),
          cache_write: pricePerMillion(details?.cacheWritePerToken),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_completion_tokens),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
