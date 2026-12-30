import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogRoute = "routes/models/index";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogModelSchema = z.object({
  apiId: z.string(),
  name: z.string(),
  contextWindow: z.number().nullish(),
  inputCost: z.number(),
  outputCost: z.number(),
  cacheReadCost: z.number().nullish(),
  cacheWriteCost: z.number().nullish(),
  vision: z.boolean().nullish(),
  reasoning: z.boolean().nullish(),
  decision: z.boolean().nullish(),
  releaseDate: z.string().nullish(),
});

const catalogSchema = z.object({
  [catalogRoute]: z.object({
    data: z.object({ models: z.array(catalogModelSchema).min(1) }),
  }),
});

type ApiModel = z.infer<typeof apiModelSchema>;
type CatalogModel = z.infer<typeof catalogModelSchema>;

function decodeReference(values: unknown[], index: number): unknown {
  const value = values[index];

  if (Array.isArray(value)) {
    return typeof value[0] === "string"
      ? undefined
      : value.map((entry) => decodeReference(values, entry));
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        values[Number(key.slice(1))],
        decodeReference(values, entry),
      ]),
    );
  }

  return value;
}

async function fetchCatalog() {
  const values = await fetchJson("https://commandcode.ai/models.data", {
    schema: z.array(z.unknown()).min(1),
    label: "CommandCode models page error",
  });

  return catalogSchema.parse(decodeReference(values, 0))[catalogRoute].data
    .models;
}

function toModelRecord(
  model: ApiModel,
  catalog: CatalogModel | undefined,
): ModelRecord {
  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    release_date: timestampFromDateInput(catalog?.releaseDate),
    features: compactObject({
      attachment: catalog?.vision ?? undefined,
      reasoning: catalog?.reasoning || undefined,
    }),
    pricing: compactObject({
      input: catalog?.inputCost,
      output: catalog?.outputCost,
      cache_read: catalog?.cacheReadCost ?? undefined,
      cache_write: catalog?.cacheWriteCost || undefined,
    }),
    limit: compactObject({
      context: integerGreaterThanZero(model.context_length),
    }),
    modalities: catalog
      ? compactObject({
          input: [
            "text" as const,
            ...(catalog.vision ? (["image"] as const) : []),
          ],
          output: catalog.decision ? undefined : ["text" as const],
        })
      : undefined,
  });
}

export const commandcodeProvider: ProviderDefinition = {
  name: "commandcode",
  outputDirectory: "data/providers/commandcode/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://api.commandcode.ai/provider/v1/models",
      { schema: responseSchema, label: "CommandCode API error" },
    );

    progress?.tick(
      `api.commandcode.ai/provider/v1/models (${response.data.length})`,
      true,
    );

    const catalog = await fetchCatalog();

    progress?.tick(`commandcode.ai/models (${catalog.length})`, true);

    const catalogById = new Map(catalog.map((model) => [model.apiId, model]));
    const listedIds = new Set(response.data.map((model) => model.id));
    const decisionModels = catalog
      .filter((model) => model.decision && !listedIds.has(model.apiId))
      .map((model) => ({
        id: model.apiId,
        name: model.name,
        context_length: model.contextWindow,
      }));

    return [...response.data, ...decisionModels].map((model) =>
      toModelRecord(model, catalogById.get(model.id)),
    );
  },
};
