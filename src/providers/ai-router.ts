import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const requiredColumns = [
  "Model",
  "Input",
  "Output",
  "Cache write",
  "Cache read",
  "Reasoning effort",
  "Unit",
];

function toModel(row: Record<string, string>): ModelRecord {
  const id = row["Model"];
  const input = parseScaledNumber(row["Input"] ?? "");
  const output = parseScaledNumber(row["Output"] ?? "");

  if (
    !id ||
    input === undefined ||
    output === undefined ||
    row["Unit"] !== "1M tokens"
  ) {
    throw new Error(`AI-ROUTER pricing row is not readable: ${id}`);
  }

  const supportsReasoning = (row["Reasoning effort"] ?? "")
    .split(",")
    .some((effort) =>
      /^(minimal|low|medium|high|xhigh|max)$/.test(effort.trim()),
    );

  return compactObject({
    id,
    name: id,
    features: supportsReasoning ? { reasoning: true } : undefined,
    pricing: compactObject({
      input,
      output,
      cache_read: parseScaledNumber(row["Cache read"] ?? ""),
      cache_write: parseScaledNumber(row["Cache write"] ?? ""),
    }),
  });
}

function parseModels(markdown: string): ModelRecord[] {
  if (!/^Currency: USD$/m.test(markdown)) {
    throw new Error("AI-ROUTER pricing page is not in USD");
  }

  const [header, ...rows] =
    markdownTables(markdown).find(([columns]) =>
      requiredColumns.every((column) => columns?.includes(column)),
    ) ?? [];

  if (!header || rows.length === 0) {
    throw new Error("AI-ROUTER pricing page has no model price table");
  }

  return rows.map((row) =>
    toModel(
      Object.fromEntries(
        header.map((column, index) => [column, row[index] ?? ""]),
      ),
    ),
  );
}

export const aiRouterProvider: ProviderDefinition = {
  name: "ai-router",
  outputDirectory: "data/providers/ai-router/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const models = parseModels(
      await fetchText("https://ai-router.dev/pricing.md", {
        label: "AI-ROUTER pricing page error",
      }),
    );

    progress?.tick(`ai-router.dev/pricing.md (${models.length})`, true);

    return models;
  },
};
