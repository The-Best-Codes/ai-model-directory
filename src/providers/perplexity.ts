import Decimal from "decimal.js";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

type PriceColumn = "input" | "output" | "cache_read" | "cache_write";

const priceColumnHeaders: Record<string, PriceColumn> = {
  input: "input",
  output: "output",
  "cache read": "cache_read",
  "cache write": "cache_write",
};

const leadingRatePattern = /^([0-9]+(?:\.[0-9]+)?)/;
const percentOffPattern = /^([0-9]+(?:\.[0-9]+)?)% off input$/i;
const modelIdCellPattern = /^`([^`]+)`$/;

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

function headerColumn(cell: string): PriceColumn | undefined {
  const label = cell
    .replace(/\(.*\)/, "")
    .trim()
    .toLowerCase();

  return priceColumnHeaders[label];
}

function parseRate(cell: string | undefined): number | undefined {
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

function parseModelTables(text: string): ModelRecord[] {
  const models: ModelRecord[] = [];
  let columns: Map<PriceColumn, number> | undefined;

  for (const line of text.split("\n")) {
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

    if (!columns || !id) {
      continue;
    }

    const cell = (column: PriceColumn) => {
      const index = columns?.get(column);
      return index === undefined ? undefined : cells[index];
    };
    const input = parseRate(cell("input"));
    const pricing = compactObject({
      input,
      output: parseRate(cell("output")),
      cache_read: parseCacheRead(cell("cache_read"), input),
      cache_write: parseRate(cell("cache_write")),
    });

    models.push(
      compactObject({
        id,
        pricing: Object.keys(pricing).length > 0 ? pricing : undefined,
      }),
    );
  }

  return models;
}

export const perplexityProvider: ProviderDefinition = {
  name: "perplexity",
  outputDirectory: "data/providers/perplexity/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const text = await fetchText(
      "https://docs.perplexity.ai/docs/agent-api/models.md",
      {
        init: { redirect: "follow" },
        label: "Perplexity docs error",
      },
    );
    const models = parseModelTables(text);

    if (models.length === 0) {
      throw new Error("Perplexity docs contained no model pricing tables");
    }

    progress?.tick(
      `docs.perplexity.ai/docs/agent-api/models (${models.length})`,
      true,
    );

    return models;
  },
};
