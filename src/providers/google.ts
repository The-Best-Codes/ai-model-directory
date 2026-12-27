import * as cheerio from "cheerio";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { documentationTimestamp } from "../lib/docs.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  inputTokenLimit: z.number().optional(),
  outputTokenLimit: z.number().optional(),
  thinking: z.boolean().optional(),
  temperature: z.number().optional(),
});

const responseSchema = z.object({
  models: z.array(apiModelSchema),
  nextPageToken: z.string().optional(),
});

type Pricing = NonNullable<ModelRecord["pricing"]>;
type Lifecycle = { releaseDate?: string; routesTo?: string };

const docsBaseUrl = "https://aistudio.google.com/docs";
const docsAttempts = 4;
const alternateTierPattern = /^(?:Batch|Flex|Priority)\s*$/m;
const ignoresTemperaturePattern =
  /^gemini-(?:3\.[5-8]-flash(?:-lite)?$|4-|helium$)/;

const modalityKeywords: ReadonlyArray<[RegExp, ModelModality]> = [
  [/\baudio\b/i, "audio"],
  [/\bimages?\b/i, "image"],
  [/\bvideos?\b/i, "video"],
  [/\bpdfs?\b/i, "file"],
  [/\bfiles?\b/i, "file"],
  [/\btext\b/i, "text"],
];

function parseModalities(value: string): ModelModality[] {
  const found = new Set<ModelModality>();
  const supported = value.replace(/[^.]*\bnot supported\b[^.]*/gi, "");

  for (const [pattern, modality] of modalityKeywords) {
    if (pattern.test(supported)) {
      found.add(modality);
    }
  }

  return ["text", "image", "audio", "video", "file"].filter(
    (entry): entry is ModelModality => found.has(entry as ModelModality),
  );
}

function parseInteger(value: string): number | undefined {
  const match = value.match(/^\s*(\d[\d,_\s]*)/)?.[1];
  const parsed = match ? Number(match.replace(/[,_\s]/g, "")) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function tableRows(html: string): string[][] {
  const $ = cheerio.load(html);

  return $("tr")
    .toArray()
    .map((row) =>
      $(row)
        .children("th, td")
        .toArray()
        .map((cell) =>
          $(cell)
            .text()
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/\s+/g, " ")
            .trim(),
        ),
    );
}

function extractTables(text: string): string[][][] {
  return Array.from(text.matchAll(/<table>[\s\S]*?<\/table>/g), ([table]) =>
    tableRows(table),
  );
}

function extractRow(
  rows: readonly string[][],
  label: RegExp,
): string | undefined {
  const row = rows.find((cells) => cells.length >= 2 && label.test(cells[0]!));

  return row?.slice(1).join(" | ");
}

function extractField(row: string, field: string): string | undefined {
  const pattern = new RegExp(
    `\\*\\*${field}\\*\\*\\s+([\\s\\S]*?)(?=\\*\\*[^*]+\\*\\*|$)`,
    "i",
  );
  const match = row.match(pattern);
  return match?.[1]?.trim();
}

function isSupported(value: string | undefined): boolean | undefined {
  if (!value) {
    return undefined;
  }

  if (/^supported\b/i.test(value)) {
    return true;
  }

  if (/^not[- ]supported\b/i.test(value)) {
    return false;
  }

  return undefined;
}

export function parseDetails(
  text: string,
  id: string,
  routesTo?: string,
): Omit<ModelRecord, "id"> | undefined {
  const table = extractTables(text).find((rows) => {
    const code = extractRow(rows, /^(?:model|agent) code/i);

    return [id, routesTo].some(
      (candidate) => candidate && code?.includes(`\`${candidate}\``),
    );
  });

  if (!table) {
    return undefined;
  }

  const result: Omit<ModelRecord, "id"> = {};
  const features: NonNullable<ModelRecord["features"]> = {};
  const limit: NonNullable<ModelRecord["limit"]> = {};
  const modalities: { input: ModelModality[]; output: ModelModality[] } = {
    input: [],
    output: [],
  };

  const dataTypesRow = extractRow(table, /supported data types/i);

  if (dataTypesRow) {
    const inputs = extractField(dataTypesRow, "Inputs?");
    const output = extractField(dataTypesRow, "Output");

    if (inputs) {
      modalities.input = parseModalities(inputs);
    }

    if (output) {
      modalities.output = parseModalities(output);
    }
  }

  const tokenLimitsRow = extractRow(table, /token limits/i);

  if (tokenLimitsRow) {
    const inputLimit = extractField(tokenLimitsRow, "Input token limit");
    const contextLimit = extractField(tokenLimitsRow, "Context window[^*]*");
    const outputLimit =
      extractField(tokenLimitsRow, "Output token limit") ??
      extractField(tokenLimitsRow, "Max output");

    if (inputLimit) {
      limit.input = integerGreaterThanZero(parseInteger(inputLimit));
      limit.context = limit.input;
    }

    if (contextLimit) {
      limit.context = integerGreaterThanZero(parseInteger(contextLimit));
    }

    if (outputLimit) {
      limit.output = integerGreaterThanZero(parseInteger(outputLimit));
    }
  }

  const capabilitiesRow = extractRow(table, /capabilities/i);

  if (capabilitiesRow) {
    const functionCalling = isSupported(
      extractField(capabilitiesRow, "Function calling"),
    );
    const structuredOutputs = isSupported(
      extractField(capabilitiesRow, "Structured outputs"),
    );
    const thinking = isSupported(extractField(capabilitiesRow, "Thinking"));
    const imageGeneration = isSupported(
      extractField(capabilitiesRow, "Image generation"),
    );
    const audioGeneration = isSupported(
      extractField(capabilitiesRow, "Audio generation"),
    );

    if (functionCalling !== undefined) {
      features.tool_call = functionCalling;
    }

    if (structuredOutputs !== undefined) {
      features.structured_output = structuredOutputs;
    }

    if (thinking !== undefined) {
      features.reasoning = thinking;
    }

    if (imageGeneration && !modalities.output.includes("image")) {
      modalities.output.push("image");
    }

    if (audioGeneration && !modalities.output.includes("audio")) {
      modalities.output.push("audio");
    }
  }

  if (modalities.input.length > 0) {
    features.attachment =
      modalities.input.includes("image") ||
      modalities.input.includes("audio") ||
      modalities.input.includes("video") ||
      modalities.input.includes("file");
  }

  const latestUpdateRow = extractRow(table, /latest update/i);

  if (latestUpdateRow) {
    result.last_updated = documentationTimestamp(latestUpdateRow);
  }

  const knowledgeCutoffRow = extractRow(table, /knowledge cutoff/i);

  if (knowledgeCutoffRow) {
    result.knowledge_cutoff = documentationTimestamp(knowledgeCutoffRow);
  }

  if (modalities.input.length > 0 || modalities.output.length > 0) {
    result.modalities = compactObject({
      input: modalities.input.length > 0 ? modalities.input : undefined,
      output: modalities.output.length > 0 ? modalities.output : undefined,
    });
  }

  return compactObject({
    ...result,
    features: compactObject(features),
    limit: compactObject(limit),
  });
}

async function fetchDocs(path: string): Promise<string | undefined> {
  const label = "Google docs error";

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetchText(`${docsBaseUrl}/${path}.md`, { label });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(`${label}: 404`)) {
        return undefined;
      }

      if (attempt === docsAttempts) {
        throw error;
      }

      await Bun.sleep(5_000 * 2 ** attempt);
    }
  }
}

async function fetchModelDetails(
  id: string,
  routesTo: string | undefined,
): Promise<Omit<ModelRecord, "id"> | undefined> {
  const text = await fetchDocs(`models/${encodeURIComponent(id)}`);
  return text ? parseDetails(text, id, routesTo) : undefined;
}

export function parseLifecycles(text: string): Map<string, Lifecycle> {
  const lifecycles = new Map<string, Lifecycle>();

  for (const [header = [], ...rows] of extractTables(text)) {
    if (header[1] !== "Release date") continue;

    for (const [model = "", releaseDate = "", , replacement = ""] of rows) {
      const id = model.match(/`([^`]+)`/)?.[1];

      if (!id) continue;

      lifecycles.set(id, {
        releaseDate: /^\w+ \d{1,2}, \d{4}$/.test(releaseDate)
          ? documentationTimestamp(releaseDate)
          : undefined,
        routesTo: replacement.match(/\brout(?:e|es|ed)\b.*? to `([^`]+)`/)?.[1],
      });
    }
  }

  return lifecycles;
}

export function parseStatedRates(text: string): Map<string, string> {
  const notices = text.replace(/\n>? */g, " ");

  return new Map(
    [
      ...notices.matchAll(
        /API requests to `([^`]+)`(?:(?!API requests)[^#])*?\brates\]\(\/docs\/pricing#([^)]+)\)/g,
      ),
    ].map(([, id = "", billedAs = ""]) => [id, billedAs]),
  );
}

function hasExpired(description: string): boolean {
  const lastDay = documentationTimestamp(
    description.match(/\bthrough (\w+ \d{1,2}, \d{4})/)?.[1],
  );

  return lastDay !== undefined && Date.now() / 1000 >= Number(lastDay) + 86_400;
}

function parseTokenPrices(value: string): { token?: number; audio?: number } {
  const result: { token?: number; audio?: number } = {};

  const tokenPrices = value.replace(/\s+or\s+~?\$[\d.]+\s*\/min\b/gi, "");

  for (const match of tokenPrices.matchAll(/\$\s*(\d+(?:\.\d+)?)([^$]*)/g)) {
    const amount = match[1];
    const description = match[2] ?? "";

    if (
      !amount ||
      /^\s*(?:per\b|\/)/i.test(description) ||
      hasExpired(description)
    ) {
      continue;
    }

    const modalities = description.match(/\(([^)]+)\)/)?.[1] ?? "";
    const audio = /\baudio\b(?! included)/i.test(modalities);
    const text = /\btext\b/i.test(modalities);

    if (audio) {
      result.audio ??= Number(amount);
    }

    if (text || !/\b(audio|image|images|video)\b/i.test(modalities)) {
      result.token ??= Number(amount);
    }
  }

  return result;
}

export function parsePricingSections(text: string): Map<string, Pricing> {
  const result = new Map<string, Pricing>();
  const sections = text.split(/^## /m).slice(1);

  for (const section of sections) {
    const idsMatch = section.match(/^\s*\*(\[?`[\s\S]*?)\*\s*$/m);

    if (!idsMatch?.[1]) {
      continue;
    }

    const ids = Array.from(idsMatch[1].matchAll(/`([^`]+)`/g)).map(
      (entry) => entry[1] as string,
    );

    if (ids.length === 0) {
      continue;
    }

    const [table] = extractTables(section.split(alternateTierPattern)[0] ?? "");

    if (!table) {
      continue;
    }

    const inputRow = extractRow(
      table,
      /^\s*(?:Text )?Input price(\s+\(.*\))?\s*$/i,
    );
    const outputRow = extractRow(table, /^\s*Output price(\s+\(.*\))?\s*$/i);
    const cacheRow = extractRow(table, /^\s*Context caching price\s*$/i);

    const pricing: Pricing = {};

    if (inputRow) {
      const prices = parseTokenPrices(inputRow);
      pricing.input = prices.token;
      pricing.input_audio = prices.audio;
    }

    const audioInputRow = extractRow(table, /^Audio input price$/i);

    if (audioInputRow) {
      pricing.input_audio = parseTokenPrices(audioInputRow).token;
    }

    if (outputRow) {
      const prices = parseTokenPrices(outputRow);
      pricing.output = prices.token;
      pricing.output_audio = prices.audio;
    }

    if (cacheRow) {
      pricing.cache_read = parseTokenPrices(cacheRow).token;
    }

    const compact = compactObject(pricing);

    if (Object.keys(compact).length === 0) {
      continue;
    }

    for (const id of ids) {
      result.set(id, compact);
    }
  }

  return result;
}

async function fetchModels(
  apiKey: string,
): Promise<z.infer<typeof apiModelSchema>[]> {
  const models: z.infer<typeof apiModelSchema>[] = [];
  let pageToken: string | undefined;
  const seen = new Set<string>();

  do {
    const url = new URL(
      "https://generativelanguage.googleapis.com/v1beta/models",
    );
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetchJson(url, {
      schema: responseSchema,
      headers: { "x-goog-api-key": apiKey },
      label: "Google API error",
    });
    models.push(...response.models);
    pageToken = response.nextPageToken;
    if (pageToken && seen.has(pageToken))
      throw new Error("Google API repeated a page token");
    if (pageToken) seen.add(pageToken);
  } while (pageToken);

  return models;
}

export const googleProvider: ProviderDefinition = {
  name: "google",
  outputDirectory: "data/providers/google/models",
  async fetchModels(progress) {
    const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;

    if (!apiKey) {
      throw new Error("GOOGLE_GENERATIVE_AI_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 3);

    const [response, pricingText, deprecationsText] = await Promise.all([
      fetchModels(apiKey),
      fetchDocs("pricing"),
      fetchDocs("deprecations"),
    ]);
    const pricing = parsePricingSections(pricingText ?? "");
    const lifecycles = parseLifecycles(deprecationsText ?? "");
    const statedRates = parseStatedRates(deprecationsText ?? "");

    if (pricing.size === 0) {
      throw new Error("Google pricing docs contained no token prices");
    }

    if (lifecycles.size === 0) {
      throw new Error("Google deprecation docs contained no models");
    }

    progress?.tick(
      `generativelanguage.googleapis.com/v1beta/models (${response.length})`,
      true,
    );
    progress?.tick(`aistudio.google.com/docs/pricing (${pricing.size})`, true);
    progress?.tick(
      `aistudio.google.com/docs/deprecations (${lifecycles.size})`,
      true,
    );

    const basicModels = response.map((model) => {
      const id = model.name.replace(/^models\//, "");

      return compactObject({
        id,
        name: model.displayName?.trim() || id,
        features: compactObject({
          reasoning: model.thinking,
          temperature: ignoresTemperaturePattern.test(id)
            ? false
            : model.temperature === undefined
              ? undefined
              : true,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.inputTokenLimit),
          input: integerGreaterThanZero(model.inputTokenLimit),
          output:
            model.outputTokenLimit === 1
              ? undefined
              : integerGreaterThanZero(model.outputTokenLimit),
        }),
      });
    });

    progress?.beginPhase("scraping", basicModels.length);

    const models = await mapWithConcurrency(basicModels, 4, async (model) => {
      const { releaseDate, routesTo } = lifecycles.get(model.id) ?? {};
      const details = await fetchModelDetails(model.id, routesTo);
      progress?.tick(model.id, true);

      return compactObject({
        ...details,
        ...model,
        release_date: releaseDate,
        features: compactObject({ ...details?.features, ...model.features }),
        limit: compactObject({ ...details?.limit, ...model.limit }),
        pricing:
          pricing.get(model.id) ?? pricing.get(statedRates.get(model.id) ?? ""),
      });
    });

    if (!models.some((model) => model.modalities)) {
      throw new Error("Google model docs contained no model details");
    }

    return models;
  },
};
