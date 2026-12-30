import { mapWithConcurrency } from "../lib/async.ts";
import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelLinkPattern = /\(\/docs\/models\/([a-z0-9][a-z0-9.-]*)\)/g;
const cacheWritePattern = /\*\*\$([\d.]+) per 1M cache-write tokens\*\*/;
const retirementPattern =
  /\*\*Scheduled retirement: ([A-Za-z]+ \d{1,2}, \d{4})\.?\*\*/;

export function parseModelIds(markdown: string): string[] {
  return [
    ...new Set(
      [...markdown.matchAll(modelLinkPattern)].map((match) => match[1]!),
    ),
  ];
}

function parseYesNo(value: string | undefined): boolean | undefined {
  if (value === "Yes") return true;
  if (value === "No") return false;
  return undefined;
}

export function parseCatalogRows(
  markdown: string,
): Map<string, Pick<ModelRecord, "pricing" | "limit">> {
  const rows = new Map<string, Pick<ModelRecord, "pricing" | "limit">>();

  for (const [headers, ...entries] of markdownTables(markdown)) {
    if (!headers?.includes("Input") || !headers.includes("Context")) continue;

    for (const entry of entries) {
      const cell = (header: string) =>
        parseScaledNumber(entry[headers.indexOf(header)] ?? "");

      rows.set(entry[0]!, {
        pricing: compactObject({
          input: cell("Input"),
          output: cell("Output"),
          cache_read: cell("Cached"),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(cell("Context")),
          output: integerGreaterThanZero(cell("Max output")),
        }),
      });
    }
  }

  return rows;
}

export function isRetired(markdown: string, now: Date): boolean {
  const retirement = documentationTimestamp(
    markdown.match(retirementPattern)?.[1],
  );

  return retirement !== undefined && Number(retirement) * 1000 <= now.getTime();
}

function outputModalities(
  purpose: string | undefined,
  outputsText: boolean,
): ModelModality[] {
  if (purpose === "Video generation") return ["video"];
  if (purpose === "Image generation") {
    return outputsText ? ["text", "image"] : ["image"];
  }
  return ["text"];
}

export function parseModelDocs(markdown: string): Omit<ModelRecord, "id"> {
  const tables = markdownTables(markdown);
  const specs = new Map<string, string>();

  for (const table of tables) {
    if (table[0]?.[0] !== "Field" || table[0]?.[1] !== "Value") continue;

    for (const [field, value] of table.slice(1)) {
      if (field && value) specs.set(field, value);
    }
  }

  const pricingTable = tables.find(
    (table) =>
      ["Input", "Token type"].includes(table[0]?.[0] ?? "") &&
      table[0]?.includes("Cached input") &&
      table.length > 1,
  );
  const cacheWriteRow = tables
    .flat()
    .find((row) => /^Cache write \(/.test(row[0] ?? ""));
  const prices = new Map<string, number | undefined>(
    pricingTable?.[0]?.map((header, index) => [
      header,
      parseScaledNumber(pricingTable[1]?.[index] ?? ""),
    ]) ?? [],
  );
  const input = filterModalities(
    specs
      .get("Modalities")
      ?.split(",")
      .map((modality) => modality.trim().replace(/^PDF$/, "file")),
  );
  const output = input
    ? outputModalities(specs.get("Best for"), prices.has("Output (text)"))
    : undefined;
  const cutoff = specs.get("Knowledge cutoff");

  return compactObject({
    name: specs.get("Model ID"),
    knowledge_cutoff:
      cutoff && cutoff !== "—" ? documentationTimestamp(cutoff) : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      tool_call: parseYesNo(specs.get("Tool / function calling")),
    }),
    pricing: compactObject({
      input: prices.get("Input"),
      output: prices.has("Token type")
        ? undefined
        : (prices.get("Output") ?? prices.get("Output (text)")),
      cache_read: prices.get("Cached input"),
      cache_write:
        prices.get("Cache write") ??
        parseScaledNumber(
          cacheWriteRow?.[1] ?? markdown.match(cacheWritePattern)?.[1] ?? "",
        ),
    }),
    limit: compactObject({
      context: integerGreaterThanZero(
        parseScaledNumber(specs.get("Context window") ?? ""),
      ),
      output: integerGreaterThanZero(
        parseScaledNumber(specs.get("Max output") ?? ""),
      ),
    }),
    modalities: compactObject({ input, output }),
  });
}

export const vivgridProvider: ProviderDefinition = {
  name: "vivgrid",
  outputDirectory: "data/providers/vivgrid/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const catalog = await fetchText("https://vivgrid.com/docs/models.md", {
      label: "Vivgrid models docs error",
    });
    const ids = parseModelIds(catalog);
    const catalogRows = parseCatalogRows(catalog);

    if (ids.length === 0 || catalogRows.size === 0) {
      throw new Error("Vivgrid models docs contained no priced models");
    }

    progress?.tick(`vivgrid.com/docs/models.md (${ids.length})`, true);
    progress?.beginPhase("details", ids.length);

    const now = new Date();
    const models = await mapWithConcurrency(
      ids,
      6,
      async (id): Promise<ModelRecord | undefined> => {
        const markdown = await fetchText(
          `https://vivgrid.com/docs/models/${id}.md`,
          { label: `Vivgrid model docs error (${id})` },
        );
        progress?.tick(id, true);

        if (isRetired(markdown, now)) return undefined;

        const details = parseModelDocs(markdown);
        const row = catalogRows.get(id);

        return {
          ...details,
          id,
          name: details.name ?? id,
          pricing: { ...row?.pricing, ...details.pricing },
          limit: { ...row?.limit, ...details.limit },
        };
      },
    );

    return models.filter((model) => model !== undefined);
  },
};
