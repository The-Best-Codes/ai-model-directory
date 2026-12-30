import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { documentationTimestamp } from "../lib/docs.ts";
import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  allModalities,
  filterModalities,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  context_window: z.number().nullish(),
  supports_tools: z.boolean().nullish(),
  supports_structured_output: z.boolean().nullish(),
  supports_thinking: z.boolean().nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const catalogBaseUrl = "https://api.ngc.nvidia.com/v2/endpoints/qc69jvmznzxy";

const catalogResponseSchema = z.object({
  artifact: z.object({
    name: z.string(),
    publisher: z.string(),
    displayName: z.string().nullish(),
    description: z.string().nullish(),
    labels: z.array(z.string()).nullish(),
    attributes: z
      .array(z.object({ key: z.string(), value: z.string().nullish() }))
      .nullish(),
  }),
});

type CatalogEntry = z.infer<typeof catalogResponseSchema>["artifact"];

function parseJsonString(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}

const catalogSpecSchema = z.object({
  attributes: z.preprocess(
    parseJsonString,
    z
      .object({
        specifications: z
          .object({
            contextLength: z.number().nullish(),
            inputModalities: z.array(z.string()).nullish(),
            outputModalities: z.array(z.string()).nullish(),
          })
          .nullish(),
        modelCapability: z
          .object({
            functionCalling: z.boolean().nullish(),
            structuredOutput: z.boolean().nullish(),
            reasoning: z.boolean().nullish(),
          })
          .nullish(),
      })
      .nullish(),
  ),
  openAPISpec: z.preprocess(parseJsonString, z.unknown()),
});

type CatalogSpec = z.infer<typeof catalogSpecSchema>;

const genericHeadings = new Set([
  "overview",
  "model",
  "description",
  "usage",
  "input",
  "output",
  "release notes",
  "model architecture",
]);

const modalityAliases = new Map<string, ModelModality>([
  ["text", "text"],
  ["string", "text"],
  ["strings", "text"],
  ["texts", "text"],
  ["image", "image"],
  ["images", "image"],
  ["vision", "image"],
  ["audio", "audio"],
  ["speech", "audio"],
  ["video", "video"],
  ["videos", "video"],
  ["file", "file"],
  ["files", "file"],
  ["pdf", "file"],
  ["pdfs", "file"],
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseName(markdown: string, displayName: string): string {
  const heading = markdown
    .match(/^#\s+(.+)$/m)?.[1]
    ?.trim()
    .replace(/\s+Overview$/, "");

  return heading &&
    !heading.includes("/") &&
    !genericHeadings.has(heading.toLowerCase())
    ? heading
    : displayName;
}

function extractSection(markdown: string, title: string): string | undefined {
  const pattern = new RegExp(
    `^#{2,3}\\s+${escapeRegex(title)}:?\\s*(?:<br>)?\\s*$([\\s\\S]*?)(?=^#{2,3}\\s+|(?![\\s\\S]))`,
    "gim",
  );
  const match = pattern.exec(markdown);
  return match?.[1]?.trim();
}

function parseReleaseDate(markdown: string): string | undefined {
  const section = extractSection(markdown, "Release Date");

  if (!section) {
    return undefined;
  }

  const candidates = [
    ...section.matchAll(/\b([A-Z][a-z]+\s+\d{1,2},\s+\d{4})\b/g),
    ...section.matchAll(/\b([A-Z][a-z]+\s+\d{4})\b/g),
    ...section.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g),
  ].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  for (const match of candidates) {
    const value =
      match[3] && match[2] && match[1]
        ? `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`
        : match[1]?.trim();
    const timestamp = documentationTimestamp(value);

    if (timestamp) {
      return timestamp;
    }
  }

  return undefined;
}

function parseKnowledgeCutoff(markdown: string): string | undefined {
  const match =
    markdown.match(
      /pre-training data has a cutoff date of\s+([A-Z][a-z]+\s+\d{4})/i,
    ) ??
    markdown.match(
      /knowledge cutoff[:\s]*([A-Z][a-z]+\s+\d{4}|[A-Z][a-z]+\s+\d{1,2},\s+\d{4})/i,
    ) ??
    markdown.match(
      /cutoff date of\s+([A-Z][a-z]+\s+\d{4}|[A-Z][a-z]+\s+\d{1,2},\s+\d{4})/i,
    );

  return documentationTimestamp(match?.[1]);
}

function normalizeModalityToken(value: string): ModelModality | undefined {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/[^a-z]+/g, " ")
    .trim();

  if (!normalized) {
    return undefined;
  }

  if (normalized.includes("image")) {
    return "image";
  }

  if (normalized.includes("audio") || normalized.includes("speech")) {
    return "audio";
  }

  if (normalized.includes("video")) {
    return "video";
  }

  if (normalized.includes("pdf") || normalized.includes("file")) {
    return "file";
  }

  for (const token of normalized.split(/\s+/)) {
    const mapped = modalityAliases.get(token);

    if (mapped) {
      return mapped;
    }
  }

  return undefined;
}

function parseModalitiesFromLabel(
  markdown: string,
  labels: readonly string[],
): ModelModality[] | undefined {
  const values = new Set<ModelModality>();

  for (const label of labels) {
    const pattern = new RegExp(
      `\\*\\*${escapeRegex(label)}:\\*\\*\\s*([^\\n]+)`,
      "ig",
    );

    for (const match of markdown.matchAll(pattern)) {
      const body = match[1]
        ?.replace(/<br\s*\\?>/gi, " ")
        .replace(/\\/g, " ")
        .trim();

      if (!body) {
        continue;
      }

      for (const piece of body.split(/[;,]|\band\b/gi)) {
        const mapped = normalizeModalityToken(piece);

        if (mapped) {
          values.add(mapped);
        }
      }
    }
  }

  return values.size > 0
    ? allModalities.filter((entry) => values.has(entry))
    : undefined;
}

function findRequestProperties(
  value: unknown,
  name: string,
): Record<string, unknown>[] {
  if (!value || typeof value !== "object") {
    return [];
  }

  const properties = (value as { properties?: Record<string, unknown> })
    .properties;
  const property = properties?.[name];

  return [
    ...(property && typeof property === "object"
      ? [property as Record<string, unknown>]
      : []),
    ...Object.values(value).flatMap((entry) =>
      findRequestProperties(entry, name),
    ),
  ];
}

function parseOutputLimit(
  openApiSpec: unknown,
  context: number | undefined,
): number | undefined {
  const maximum = findRequestProperties(openApiSpec, "max_tokens")
    .flatMap((property) => [
      property,
      ...(Array.isArray(property.anyOf) ? property.anyOf : []),
    ])
    .map((schema) => schema?.maximum)
    .find((value) => typeof value === "number");
  const output = integerGreaterThanZero(maximum);

  return output && context && output >= context ? undefined : output;
}

function parseCatalogEntry(
  entry: CatalogEntry,
  spec: CatalogSpec | undefined,
): Omit<ModelRecord, "id"> {
  const card = entry.description ?? "";
  const specifications = spec?.attributes?.specifications;
  const capability = spec?.attributes?.modelCapability;
  const input =
    filterModalities(specifications?.inputModalities) ??
    parseModalitiesFromLabel(card, [
      "Input Type",
      "Input Types",
      "Input Type(s)",
    ]);
  const output =
    filterModalities(specifications?.outputModalities) ??
    parseModalitiesFromLabel(card, [
      "Output Type",
      "Output Types",
      "Output Type(s)",
    ]);
  const context = integerGreaterThanZero(specifications?.contextLength);

  return compactObject({
    name: parseName(card, entry.displayName ?? entry.name),
    release_date: parseReleaseDate(card),
    knowledge_cutoff: parseKnowledgeCutoff(card),
    open_weights: entry.labels?.includes("Open Weights") || undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: capability?.reasoning ?? undefined,
      tool_call: capability?.functionCalling ?? undefined,
      structured_output: capability?.structuredOutput ?? undefined,
      temperature:
        findRequestProperties(spec?.openAPISpec, "temperature").length > 0 ||
        undefined,
    }),
    limit: compactObject({
      context,
      output: parseOutputLimit(spec?.openAPISpec, context),
    }),
    modalities: compactObject({ input, output }),
  });
}

function isDeprecated(entry: CatalogEntry): boolean {
  const deprecation = documentationTimestamp(
    entry.attributes?.find(({ key }) => key === "DEPRECATION")?.value ??
      undefined,
  );

  return deprecation !== undefined && Number(deprecation) * 1000 <= Date.now();
}

async function fetchCatalogJson<T extends z.ZodTypeAny>(
  path: string,
  schema: T,
): Promise<z.infer<T> | undefined> {
  const label = `Nvidia catalog error (${path})`;

  try {
    return await fetchJson(`${catalogBaseUrl}/${path}`, { schema, label });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${label}: 404`)) {
      return undefined;
    }

    throw error;
  }
}

async function fetchCatalogEntry(
  id: string,
): Promise<CatalogEntry | undefined> {
  const [publisher, ...rest] = id.toLowerCase().split("/");
  const name = rest.join("/");
  const slugs = new Set([
    name.replace(/\./g, "_"),
    name,
    name.replace(/\./g, "-"),
  ]);

  for (const slug of slugs) {
    const response = await fetchCatalogJson(slug, catalogResponseSchema);

    if (response && response.artifact.publisher.toLowerCase() === publisher) {
      return response.artifact;
    }
  }

  return undefined;
}

async function fetchModel(model: ApiModel): Promise<ModelRecord | undefined> {
  const entry = await fetchCatalogEntry(model.id);

  if (!entry) {
    return applyApiFields({ id: model.id, name: model.id }, model);
  }

  if (isDeprecated(entry)) {
    return undefined;
  }

  const spec = await fetchCatalogJson(`${entry.name}/spec`, catalogSpecSchema);

  return applyApiFields(
    { id: model.id, ...parseCatalogEntry(entry, spec) },
    model,
  );
}

function applyApiFields(record: ModelRecord, model: ApiModel): ModelRecord {
  return compactObject({
    ...record,
    features: compactObject({
      ...record.features,
      reasoning: model.supports_thinking ?? record.features?.reasoning,
      tool_call: model.supports_tools ?? record.features?.tool_call,
      structured_output:
        model.supports_structured_output ?? record.features?.structured_output,
    }),
    limit: compactObject({
      ...record.limit,
      context:
        integerGreaterThanZero(model.context_window) ?? record.limit?.context,
    }),
  });
}

export const nvidiaProvider: ProviderDefinition = {
  name: "nvidia",
  outputDirectory: "data/providers/nvidia/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://integrate.api.nvidia.com/v1/models",
      {
        schema: responseSchema,
        label: "Nvidia API error",
      },
    );

    const models = [
      ...new Map(response.data.map((model) => [model.id, model])).values(),
    ];

    if (models.length === 0) {
      throw new Error("Nvidia API returned no models");
    }

    progress?.tick(
      `integrate.api.nvidia.com/v1/models (${models.length})`,
      true,
    );

    progress?.beginPhase("fetching", models.length);

    const records = await mapWithConcurrency(models, 8, async (model) => {
      const record = await fetchModel(model);
      progress?.tick(model.id, record !== undefined);

      return record;
    });

    return records.filter((record) => record !== undefined);
  },
};
