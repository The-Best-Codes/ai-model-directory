import Decimal from "decimal.js";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

function parseTable(html: string, headers: readonly string[]) {
  const table = [...html.matchAll(/<table[^>]*>(.*?)<\/table>/gs)]
    .map(([, body = ""]) =>
      [...body.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)].map(([, row = ""]) =>
        [...row.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/gs)].map(([, cell = ""]) =>
          cell.replace(/<[^>]*>/g, "").trim(),
        ),
      ),
    )
    .find(([header]) => header?.join("|") === headers.join("|"));

  if (!table || table.length < 2) {
    throw new Error(`meraGPT docs have no table with: ${headers.join(", ")}`);
  }

  return table.slice(1);
}

function parsePrice(cell: string | undefined) {
  const amount = cell?.match(/^\$(\d+(?:\.\d+)?) \/ 1M$/)?.[1];

  if (!amount) {
    throw new Error(`meraGPT docs have an unexpected price: ${cell}`);
  }

  return new Decimal(amount).toNumber();
}

function parseTokens(value: string | undefined) {
  return value
    ? integerGreaterThanZero(new Decimal(value.replaceAll(",", "")).toNumber())
    : undefined;
}

function parseModelPage(html: string, id: string) {
  const name = html
    .match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1]
    ?.replace(/<[^>]*>/g, "")
    .trim();
  const maxOutput = html.match(
    /<dt[^>]*>max output<\/dt><dd[^>]*>([^<]+)<\/dd>/,
  )?.[1];

  if (!name || !maxOutput) {
    throw new Error(`meraGPT model page for ${id} has no name or max output`);
  }

  return {
    name,
    output: parseTokens(maxOutput.match(/^([\d,]+) tokens$/)?.[1]),
  };
}

export const meragptProvider: ProviderDefinition = {
  name: "meragpt",
  outputDirectory: "data/providers/meragpt/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const docs = await fetchText("https://meragpt.com/docs/models", {
      label: "meraGPT models docs error",
    });
    const models = parseTable(docs, [
      "model",
      "context",
      "input, per 1M tokens",
      "output, per 1M tokens",
      "status",
    ]).filter(([, , , , status]) => status === "Available");
    const maxInputs = new Map(
      parseTable(docs, ["model", "max input", "max output"]).map(
        ([id, maxInput = ""]) => [id, maxInput],
      ),
    );

    if (models.length === 0) {
      throw new Error("meraGPT docs list no available models");
    }

    progress?.tick(`meragpt.com/docs/models (${models.length})`, true);
    progress?.beginPhase("fetching details", models.length);

    const records: ModelRecord[] = [];

    for (const [id = "", context, inputPrice, outputPrice] of models) {
      const page = parseModelPage(
        await fetchText(`https://meragpt.com/models/${id}`, {
          label: `meraGPT ${id} page error`,
        }),
        id,
      );
      const maxInput = maxInputs.get(id);

      if (maxInput === undefined) {
        throw new Error(`meraGPT docs have no request size for ${id}`);
      }

      const input: ModelModality[] = /\bimages?\b/.test(maxInput)
        ? ["text", "image"]
        : ["text"];

      records.push(
        compactObject({
          id,
          name: page.name,
          features: { attachment: hasAttachmentSupport(input) },
          pricing: {
            input: parsePrice(inputPrice),
            output: parsePrice(outputPrice),
          },
          limit: compactObject({
            context: parseTokens(context?.match(/^[\d,]+$/)?.[0]),
            output: page.output,
          }),
          modalities: { input, output: ["text" as const] },
        }),
      );
      progress?.tick(id, true);
    }

    return records;
  },
};
