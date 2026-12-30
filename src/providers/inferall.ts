import { parseScaledNumber } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const tokenPriceHeader = "Input / M";
const substitutedModelLabel = "served by a default model";
const modelRowPattern =
  /<tr\b[^>]*><td\b[^>]*>(?:(?!<\/td>).)*?<code>([^<]+)<\/code>(?:(?!<\/td>).)*<\/td><td\b[^>]*>(\$[\d.,]+)<\/td><td\b[^>]*>(\$[\d.,]+)<\/td>/gs;

function parseSection(section: string): ModelRecord[] {
  const heading = section
    .slice(0, section.indexOf("</h2>"))
    .replace(/<!--.*?-->/g, "");
  const listedCount = Number(heading.match(/\((\d+)\)\s*$/)?.[1]);
  const rows = [...section.matchAll(modelRowPattern)];

  if (rows.length !== listedCount) {
    throw new Error(
      `InferAll models page error: parsed ${rows.length} of ${listedCount} models in a section`,
    );
  }

  return rows
    .filter(([row]) => !row.includes(substitutedModelLabel))
    .map(([, id = "", input = "", output = ""]) =>
      compactObject({
        id,
        name: id,
        pricing: compactObject({
          input: parseScaledNumber(input),
          output: parseScaledNumber(output),
        }),
      }),
    );
}

export const inferallProvider: ProviderDefinition = {
  name: "inferall",
  outputDirectory: "data/providers/inferall/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const page = await fetchText("https://inferall.ai/models", {
      label: "InferAll models page error",
    });
    const markup = page.replace(/<script\b.*?<\/script>/gs, "");
    const models = markup
      .split(/<h2\b[^>]*>/)
      .slice(1)
      .filter((section) => section.includes(tokenPriceHeader))
      .flatMap(parseSection);

    if (models.length === 0) {
      throw new Error("InferAll models page error: no token-priced models");
    }

    progress?.tick(`inferall.ai/models (${models.length})`, true);

    return models;
  },
};
