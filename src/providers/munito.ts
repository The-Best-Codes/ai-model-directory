import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.munito.ai/inference/v1/models";

const documentationUrl = "https://docs.munito.ai/models.md";

const priceRegion = "Global";

const tokenPriceUnit = "Prices in USD for each million tokens.";

const placeholderCreated = 1_735_689_600;

const pdfOnlyModelIds = new Set(["munito/ocr-fast"]);

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const modelKindSchema = z.enum(["chat", "decision", "embedding", "ocr"]);

function parseOpenWeightNames(documentation: string) {
  const table = markdownTables(documentation).find(
    ([header]) => header?.[0] === "Model" && header[1] === "Weights",
  );

  if (!table) {
    throw new Error("Munito AI weights table was not found");
  }

  return new Set(
    table
      .slice(1)
      .filter(([, weights]) => weights)
      .map(([name]) => name),
  );
}

function parseTokenPricing(id: string, card: string) {
  const [header, ...rows] = markdownTables(card)[0] ?? [];
  const standardRow = rows.find(
    ([region, tier]) => region === priceRegion && tier === "standard",
  );
  const price = (column: string) =>
    parseScaledNumber(standardRow?.[header?.indexOf(column) ?? -1] ?? "");
  const input = price("Input");

  if (input === undefined) {
    throw new Error(`Munito AI standard price was not found for ${id}`);
  }

  return compactObject({
    input,
    output: price("Output"),
    cache_read: price("Cached input"),
  });
}

function inputModalities(
  id: string,
  kind: z.infer<typeof modelKindSchema>,
  capabilities: string[],
): ModelModality[] | undefined {
  if (kind === "ocr") {
    return pdfOnlyModelIds.has(id) ? ["file"] : ["file", "image"];
  }

  return filterModalities(["text", ...capabilities]);
}

function parseModelCards(documentation: string) {
  if (!documentation.includes(tokenPriceUnit)) {
    throw new Error("Munito AI token price unit was not found");
  }

  const openWeightNames = parseOpenWeightNames(documentation);
  const cards = [
    ...documentation.matchAll(/<ModelCard\s([^>]*)>([\s\S]*?)<\/ModelCard>/g),
  ].map(([, attributeText = "", card = ""]) => {
    const attributes = new Map(
      [...attributeText.matchAll(/(\w+)="([^"]*)"/g)].map(
        ([, key, value]) => [key, value] as const,
      ),
    );
    const id = z.string().parse(attributes.get("model"));
    const kind = modelKindSchema.parse(attributes.get("kind"));
    const capabilities = attributes.get("features")?.split(" ") ?? [];
    const linkedName = card.match(/\*\*\[([^\]]+)\]/)?.[1];
    const input = inputModalities(id, kind, capabilities);

    return [
      id,
      {
        name: linkedName?.replace(/ \(deprecated\)$/, ""),
        open_weights:
          linkedName && openWeightNames.has(linkedName) ? true : undefined,
        features: compactObject({
          attachment:
            kind === "embedding" ? undefined : hasAttachmentSupport(input),
          reasoning: capabilities.includes("reasoning") || undefined,
          tool_call: capabilities.includes("tools") || undefined,
          structured_output: capabilities.includes("structured") || undefined,
        }),
        pricing: kind === "ocr" ? undefined : parseTokenPricing(id, card),
        limit: compactObject({
          context: integerGreaterThanZero(
            Number(attributes.get("context") ?? 0),
          ),
        }),
        modalities: compactObject({
          input,
          output:
            kind === "chat" || kind === "ocr" ? ["text" as const] : undefined,
        }),
      },
    ] as const;
  });

  if (cards.length === 0) {
    throw new Error("Munito AI model documentation returned no models");
  }

  return new Map(cards);
}

export const munitoProvider: ProviderDefinition = {
  name: "munito",
  outputDirectory: "data/providers/munito/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Munito AI API error",
    });

    progress?.tick(
      `api.munito.ai/inference/v1/models (${response.data.length})`,
      true,
    );

    const documentedModels = parseModelCards(
      await fetchText(documentationUrl, {
        label: "Munito AI model documentation error",
      }),
    );

    progress?.tick(`docs.munito.ai/models.md (${documentedModels.size})`, true);

    return response.data.map((model) => {
      const documented = documentedModels.get(model.id);

      return compactObject({
        ...documented,
        id: model.id,
        name: documented?.name ?? model.id,
        release_date:
          model.created === placeholderCreated
            ? undefined
            : timestampFromUnixSeconds(model.created),
      });
    });
  },
};
