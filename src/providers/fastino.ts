import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogUrl = "https://docs.fastino.ai/concepts/models.md";
const fineTunedOnlyPattern = /^(.+) serve only your fine-tuned checkpoints/m;

function requiredNumber(
  row: Map<string | undefined, string>,
  column: string,
): number {
  const value = parseScaledNumber(row.get(column) ?? "");

  if (value === undefined) {
    throw new Error(
      `Fastino docs error: no "${column}" for ${row.get("Model ID")}`,
    );
  }

  return value;
}

function parseCatalog(markdown: string): ModelRecord[] {
  const section =
    markdown
      .split(/^## /m)
      .find((part) => part.startsWith("Inference models")) ?? "";
  const fineTunedOnly = new Set(
    section.match(fineTunedOnlyPattern)?.[1]?.split(/, | and /),
  );

  return markdownTables(section)
    .flatMap(([header, ...rows]) =>
      rows.map(
        (cells) =>
          new Map(cells.map((cell, index) => [header?.[index], cell] as const)),
      ),
    )
    .filter((row) => !fineTunedOnly.has(row.get("Model") ?? ""))
    .map((row) => ({
      id: row.get("Model ID") ?? "",
      name: row.get("Model"),
      pricing: {
        input: requiredNumber(row, "Input / 1M tokens"),
        output: requiredNumber(row, "Output / 1M tokens"),
      },
      limit: compactObject({
        context: integerGreaterThanZero(
          parseScaledNumber(row.get("Context Window") ?? ""),
        ),
        input: integerGreaterThanZero(
          parseScaledNumber(row.get("SystemOne rendered-prompt limit") ?? ""),
        ),
      }),
      modalities: { input: ["text"], output: ["text"] },
    }));
}

export const fastinoProvider: ProviderDefinition = {
  name: "fastino",
  outputDirectory: "data/providers/fastino/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const models = parseCatalog(
      await fetchText(catalogUrl, { label: "Fastino docs error" }),
    );

    if (models.length === 0) {
      throw new Error("Fastino docs error: no inference models found");
    }

    progress?.tick(
      `docs.fastino.ai/concepts/models.md (${models.length})`,
      true,
    );

    return models;
  },
};
