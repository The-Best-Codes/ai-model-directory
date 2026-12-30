import Decimal from "decimal.js";

import { plainMarkdown } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { normalizeModelId } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { mergeModelLists } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

type Column =
  | "input"
  | "output"
  | "reasoning"
  | "cache_read"
  | "cache_write"
  | "context"
  | "max_output"
  | "dimensions"
  | "image_input"
  | "docs";

const docsPages = [
  "agent-api/models",
  "orchestrator/models",
  "embeddings/contextualized-embeddings",
  "getting-started/pricing",
];

const columnHeaders: Record<string, Column> = {
  input: "input",
  "price ($/1m tokens)": "input",
  "price ($/1m input tokens)": "input",
  output: "output",
  "output tokens": "output",
  reasoning: "reasoning",
  "cache read": "cache_read",
  "cache write": "cache_write",
  context: "context",
  "context window": "context",
  "max output": "max_output",
  dimensions: "dimensions",
  images: "image_input",
  docs: "docs",
};

const sectionModalities: Record<string, ModelRecord["modalities"]> = {
  "Image Models": { input: ["text"], output: ["image"] },
  "Video Models": { input: ["text", "image"], output: ["video"] },
};

const leadingRatePattern = /^(?:\\?\$)?([0-9]+(?:\.[0-9]+)?)/;
const percentOffPattern = /^([0-9]+(?:\.[0-9]+)?)% off input$/i;
const tokenLimitPattern = /^([0-9][0-9,]*)(K?)$/;
const modelIdCellPattern = /^\[?`([^`]+)`(?:\]\([^)]*\))?$/;
const sectionHeadingPattern = /^## (.+)$/;

function splitTableRow(line: string): string[] | undefined {
  const row = line.replace(/^>\s*/, "").trim();

  if (!row.startsWith("|") || !row.endsWith("|")) {
    return undefined;
  }

  return row
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function headerColumn(cell: string): Column | undefined {
  const label = plainMarkdown(cell).toLowerCase();

  return (
    columnHeaders[label] ?? columnHeaders[label.replace(/\(.*\)/, "").trim()]
  );
}

function parseRate(cell: string | undefined): number | undefined {
  if (cell?.toLowerCase() === "free") {
    return 0;
  }

  const value = cell ? leadingRatePattern.exec(cell)?.[1] : undefined;

  return value === undefined ? undefined : new Decimal(value).toNumber();
}

function parseCacheRead(
  cell: string | undefined,
  input: number | undefined,
): number | undefined {
  const percentOff = cell ? percentOffPattern.exec(cell)?.[1] : undefined;

  if (percentOff === undefined) {
    return parseRate(cell);
  }

  return input === undefined
    ? undefined
    : new Decimal(input)
        .mul(new Decimal(100).minus(percentOff))
        .div(100)
        .toNumber();
}

function parseTokenLimit(cell: string | undefined): number | undefined {
  const match = cell ? tokenLimitPattern.exec(cell) : undefined;

  return match?.[1]
    ? new Decimal(match[1].replaceAll(",", ""))
        .mul(match[2] ? 1024 : 1)
        .toNumber()
    : undefined;
}

function parseName(cell: string | undefined, id: string): string | undefined {
  const name = cell ? plainMarkdown(cell) : "";

  return normalizeModelId(name) === normalizeModelId(id.split("/").at(-1) ?? id)
    ? name
    : undefined;
}

function parseModelTables(text: string): ModelRecord[] {
  const models = new Map<string, ModelRecord>();
  let columns: Map<Column, number> | undefined;
  let section = "";

  for (const line of text.split("\n")) {
    section = sectionHeadingPattern.exec(line)?.[1]?.trim() ?? section;
    const cells = splitTableRow(line);

    if (!cells) {
      columns = undefined;
      continue;
    }

    if (cells[0]?.toLowerCase() === "model") {
      columns = new Map();

      cells.forEach((cell, index) => {
        const column = headerColumn(cell);

        if (column) {
          columns?.set(column, index);
        }
      });

      continue;
    }

    const id = modelIdCellPattern.exec(cells[0] ?? "")?.[1];

    if (!columns || !id || models.has(id)) {
      continue;
    }

    const cell = (column: Column) => {
      const index = columns?.get(column);
      return index === undefined ? undefined : cells[index];
    };
    const input = parseRate(cell("input"));
    const pricing = compactObject({
      input,
      output: parseRate(cell("output")),
      reasoning: parseRate(cell("reasoning")),
      cache_read: parseCacheRead(cell("cache_read"), input),
      cache_write: parseRate(cell("cache_write")),
    });

    const context = parseTokenLimit(cell("context"));
    const maxOutput = parseTokenLimit(cell("max_output"));
    const limit = compactObject({
      context,
      output: maxOutput === context ? undefined : maxOutput,
    });
    const embeddingModalities: ModelRecord["modalities"] = columns.has(
      "dimensions",
    )
      ? { input: columns.has("image_input") ? ["text", "image"] : ["text"] }
      : undefined;

    models.set(
      id,
      compactObject({
        id,
        name: parseName(cell("docs"), id),
        pricing: Object.keys(pricing).length > 0 ? pricing : undefined,
        limit: Object.keys(limit).length > 0 ? limit : undefined,
        modalities: sectionModalities[section] ?? embeddingModalities,
      }),
    );
  }

  return [...models.values()];
}

export const perplexityProvider: ProviderDefinition = {
  name: "perplexity",
  outputDirectory: "data/providers/perplexity/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", docsPages.length);

    const modelLists = await Promise.all(
      docsPages.map(async (page) => {
        const text = await fetchText(
          `https://docs.perplexity.ai/docs/${page}.md`,
          {
            init: { redirect: "follow" },
            label: `Perplexity docs error (${page})`,
          },
        );
        const models = parseModelTables(text);

        if (models.length === 0) {
          throw new Error(`Perplexity docs page ${page} contained no models`);
        }

        progress?.tick(
          `docs.perplexity.ai/docs/${page} (${models.length})`,
          true,
        );

        return models;
      }),
    );

    return modelLists.reduce(mergeModelLists);
  },
};
