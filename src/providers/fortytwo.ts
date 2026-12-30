import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://docs.fortytwo.network/docs/models.md";
const pricingUrl = "https://docs.fortytwo.network/docs/pricing.md";

function requiredCell(
  cells: readonly string[] | undefined,
  index: number,
  label: string,
): string {
  const value = cells?.[index];

  if (!value) {
    throw new Error(`Fortytwo docs are missing "${label}"`);
  }

  return value;
}

function requiredNumber(value: string, label: string): number {
  const parsed = parseScaledNumber(value);

  if (parsed === undefined) {
    throw new Error(`Fortytwo docs have an unreadable "${label}": ${value}`);
  }

  return parsed;
}

function parsePricing(markdown: string): Map<string, ModelRecord["pricing"]> {
  const table = markdownTables(markdown).find(
    ([header]) =>
      header?.includes("Model ID") && header.includes("Input / 1M tokens"),
  );
  const [header = [], ...rows] = table ?? [];

  function price(row: readonly string[], label: string): number {
    return requiredNumber(
      requiredCell(row, header.indexOf(label), label),
      label,
    );
  }

  return new Map(
    rows.map((row) => [
      requiredCell(row, header.indexOf("Model ID"), "Model ID"),
      {
        input: price(row, "Input / 1M tokens"),
        output: price(row, "Output / 1M tokens"),
        cache_read: price(row, "Cached input / 1M tokens"),
      },
    ]),
  );
}

function parseModels(
  markdown: string,
  pricingById: ReadonlyMap<string, ModelRecord["pricing"]>,
): ModelRecord[] {
  const table = markdownTables(markdown).find((rows) =>
    rows.some(([label]) => label === "Context window (tokens)"),
  );
  const [names = [], ...rows] = table ?? [];
  const rowsByLabel = new Map(rows.map((row) => [row[0], row]));

  return names.slice(1).flatMap((name, offset) => {
    const cell = (label: string) =>
      requiredCell(rowsByLabel.get(label), offset + 1, label);

    if (/^on request/i.test(cell("Access"))) {
      return [];
    }

    const id = cell("Model ID");
    const pricing = id.endsWith(":free")
      ? { input: 0, output: 0 }
      : pricingById.get(id);

    if (!pricing) {
      throw new Error(`Fortytwo pricing page has no price for ${id}`);
    }

    const input = filterModalities(cell("Input").split(","));
    const supportedParameters = cell("Sampling parameters")
      .split(/\bNot\b/)[0]
      ?.split(/[,.]/);

    return [
      compactObject({
        id,
        name,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: /\b(low|medium|high)\b/.test(cell("Reasoning effort")),
          tool_call: /^yes\b/i.test(cell("Tool calling")),
          structured_output: cell("Structured output").includes("json_schema"),
          temperature: hasAnyString(supportedParameters, "temperature"),
        }),
        pricing,
        limit: compactObject({
          context: integerGreaterThanZero(
            parseScaledNumber(cell("Context window (tokens)")),
          ),
          output: integerGreaterThanZero(
            parseScaledNumber(cell("Max output (tokens)")),
          ),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(cell("Output").split(",")),
        }),
      }),
    ];
  });
}

export const fortytwoProvider: ProviderDefinition = {
  name: "fortytwo",
  outputDirectory: "data/providers/fortytwo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const pricingById = parsePricing(
      await fetchText(pricingUrl, { label: "Fortytwo pricing docs error" }),
    );

    progress?.tick(
      `docs.fortytwo.network/docs/pricing.md (${pricingById.size})`,
      true,
    );

    const models = parseModels(
      await fetchText(modelsUrl, { label: "Fortytwo models docs error" }),
      pricingById,
    );

    if (models.length === 0) {
      throw new Error("Fortytwo models page lists no callable models");
    }

    progress?.tick(
      `docs.fortytwo.network/docs/models.md (${models.length})`,
      true,
    );

    return models;
  },
};
