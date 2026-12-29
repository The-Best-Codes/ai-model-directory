import * as cheerio from "cheerio";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { timestampFromUnixSeconds } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type Pricing = NonNullable<ModelRecord["pricing"]>;

const docsBaseUrl = "https://developers.openai.com/api/docs";
const alternateTierPattern = /^(?:Fast|Ultrafast|Batch|Flex)\s*$/m;
const snapshotSuffixPattern = /-(?:\d{4}-\d{2}-\d{2}|\d{4})$/;

const textPriceColumns: Record<string, keyof Pricing> = {
  input: "input",
  output: "output",
  "cached input": "cache_read",
  "30m write": "cache_write",
  "audio input": "input_audio",
  "text input": "input",
  "text output": "output",
};

const audioPriceColumns: Record<string, keyof Pricing> = {
  input: "input_audio",
  output: "output_audio",
};

function parsePrice(value: string): number | undefined {
  return /^(?:\$[\d,.]+|free)$/i.test(value)
    ? parseScaledNumber(value)
    : undefined;
}

export function parsePricing(markdown: string): Map<string, Pricing> {
  const pricing = new Map<string, Pricing>();

  for (const section of markdown.split(/^\s*(?=<a id=)/m)) {
    const standard = section.split(alternateTierPattern)[0] ?? "";

    for (const [header = [], ...rows] of markdownTables(standard)) {
      const columns = header.map((cell) =>
        cell.toLowerCase().replace(/^short context /, ""),
      );
      const modelColumn = columns.indexOf("model");
      const modalityColumn = columns.indexOf("modality");

      if (modelColumn < 0 || columns.includes("training")) continue;

      for (const row of rows) {
        const model = row[modelColumn] ?? "";
        const id = model.split(" ")[0];
        const modality = row[modalityColumn]?.toLowerCase() ?? "text";

        if (!id || model.includes("(long context)") || modality === "image") {
          continue;
        }

        const keys =
          modality === "audio" ? audioPriceColumns : textPriceColumns;
        const prices = pricing.get(id) ?? {};

        for (const [index, column] of columns.entries()) {
          const key = keys[column];
          const value = parsePrice(row[index] ?? "");
          if (key && value !== undefined) prices[key] = value;
        }

        if (Object.keys(prices).length > 0) pricing.set(id, prices);
      }
    }
  }

  return pricing;
}

export function parseDetails(
  markdown: string,
): Omit<ModelRecord, "id"> | undefined {
  const name = markdown.match(/^# (.+)$/m)?.[1]?.trim();
  const details = markdown.match(
    /^## Model details\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m,
  )?.[1];

  if (!name || !details) {
    return undefined;
  }

  const introduction = markdown.slice(0, markdown.indexOf("\nModel ID:"));
  const tagline = introduction.match(/^> .*$/gm)?.at(-1) ?? "";
  const modalities = (direction: string) =>
    filterModalities(
      details
        .match(new RegExp(`^- ${direction} modalities: (.+)$`, "m"))?.[1]
        ?.split(","),
    );
  const count = (pattern: RegExp) =>
    parseScaledNumber(details.match(pattern)?.[1] ?? "");
  const input = modalities("Input");

  return compactObject({
    name,
    knowledge_cutoff: documentationTimestamp(
      details.match(/^- (.+) knowledge cutoff$/m)?.[1],
    ),
    open_weights: /\bopen[- ]weights?\b/i.test(tagline) ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: /^- Reasoning token support$/m.test(details)
        ? true
        : undefined,
    }),
    limit: compactObject({
      context: count(/^- ([\d,]+) context window$/m),
      input: count(/^- Maximum input tokens: ([\d,]+)$/m),
      output: count(/^- ([\d,]+) max output tokens$/m),
    }),
    modalities: compactObject({ input, output: modalities("Output") }),
  });
}

export function parseFeatures(
  html: string,
): NonNullable<ModelRecord["features"]> {
  const $ = cheerio.load(html);
  const support = (label: string) => {
    const statuses = $("div")
      .filter((_, element) => $(element).text().trim() === label)
      .map((_, element) => $(element).next().text().trim().toLowerCase())
      .get();

    if (statuses.includes("supported")) return true;
    return statuses.includes("not supported") ? false : undefined;
  };

  return compactObject({
    tool_call: support("Function calling"),
    structured_output: support("Structured outputs"),
  });
}

async function fetchModelPage(path: string): Promise<string | undefined> {
  const label = "OpenAI model docs error";

  try {
    return await fetchText(`${docsBaseUrl}/models/${path}`, { label });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${label}: 404`)) {
      return undefined;
    }

    throw error;
  }
}

async function fetchModelDetails(
  id: string,
  pricing: Map<string, Pricing>,
): Promise<Omit<ModelRecord, "id">> {
  const baseId = id.replace(snapshotSuffixPattern, "");

  for (const pageId of new Set([id, baseId, `${baseId}-latest`])) {
    if (pageId !== id && baseId === id) break;

    const path = encodeURIComponent(pageId);
    const markdown = await fetchModelPage(`${path}.md`);

    if (!markdown) continue;
    if (!markdown.includes(`\`${id}\``)) break;

    const details = parseDetails(markdown);
    const html = details ? await fetchModelPage(path) : undefined;

    return compactObject({
      ...details,
      name: pageId === id ? details?.name : id,
      features: { ...details?.features, ...parseFeatures(html ?? "") },
      pricing: pricing.get(pageId),
    });
  }

  return compactObject({ pricing: pricing.get(id) });
}

export const openaiProvider: ProviderDefinition = {
  name: "openai",
  outputDirectory: "data/providers/openai/models",
  async fetchModels(progress) {
    const apiKey = process.env.OPENAI_API_KEY;

    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.openai.com/v1/models", {
      schema: responseSchema,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "OpenAI API error",
    });

    progress?.tick(`api.openai.com/v1/models (${response.data.length})`, true);

    const basicModels = response.data.map((model) => ({
      id: model.id,
      name: model.id,
      release_date: timestampFromUnixSeconds(model.created),
    }));

    const pricing = parsePricing(
      await fetchText(`${docsBaseUrl}/pricing.md`, {
        label: "OpenAI pricing docs error",
      }),
    );

    if (pricing.size === 0) {
      throw new Error("OpenAI pricing page contained no model prices");
    }

    progress?.beginPhase("scraping", basicModels.length);

    const models = await mapWithConcurrency(basicModels, 8, async (model) => {
      const details = await fetchModelDetails(model.id, pricing);
      progress?.tick(model.id, true);
      return { ...model, ...details };
    });

    if (!models.some((model) => model.modalities)) {
      throw new Error("OpenAI model docs contained no model details");
    }

    return models;
  },
};
