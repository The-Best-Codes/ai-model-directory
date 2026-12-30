import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { timestampFromUnixSeconds } from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.eu.munito.ai/inference/v1/models";

const catalogUrl = "https://docs.munito.ai/models.md";

const placeholderCreated = Date.UTC(2025, 0, 1) / 1000;

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type CatalogEntry = Pick<
  ModelRecord,
  "name" | "open_weights" | "features" | "pricing" | "limit" | "modalities"
>;

function parseEuPricing(id: string, card: string): ModelRecord["pricing"] {
  const [header, ...rows] = markdownTables(card)[0] ?? [];
  const row = rows.find(
    ([region, tier]) => region === "EU" && tier === "standard",
  );
  const price = (column: string) =>
    parseScaledNumber(row?.[header?.indexOf(column) ?? -1] ?? "");
  const input = price("Input");

  if (input === undefined) {
    throw new Error(`Munito AI (EU) standard price was not found for ${id}`);
  }

  return compactObject({
    input,
    output: price("Output"),
    cache_read: price("Cached input"),
  });
}

function parseModalities(
  kind: string | undefined,
  features: Set<string>,
  card: string,
): ModelRecord["modalities"] {
  if (kind === "ocr") {
    const input: ModelModality[] = card.includes("text layer of each PDF page")
      ? ["file"]
      : ["file", "image"];

    return { input, output: ["text"] };
  }

  const media = (["image", "video", "audio"] as const).filter((modality) =>
    features.has(modality),
  );

  return compactObject({
    input: ["text" as const, ...media],
    output: kind === "chat" ? ["text" as const] : undefined,
  });
}

function parseCatalog(text: string): Map<string, CatalogEntry> {
  if (!text.includes("Prices in USD for each million tokens.")) {
    throw new Error("Munito AI (EU) catalog no longer states USD token prices");
  }

  const openWeightPages = new Set(
    [
      ...text.matchAll(
        /^\| \[[^\]]+\]\(https:\/\/docs\.munito\.ai\/models\/([^)]+)\) \| .*\(https:\/\/huggingface\.co\//gm,
      ),
    ].map((match) => match[1]),
  );
  const catalog = new Map<string, CatalogEntry>();

  for (const [, attributeText = "", card = ""] of text.matchAll(
    /<ModelCard ([^>]*)>([\s\S]*?)<\/ModelCard>/g,
  )) {
    const attributes = new Map(
      [...attributeText.matchAll(/(\w+)="([^"]*)"/g)].map(
        ([, key, value]) => [key, value] as const,
      ),
    );
    const id = attributes.get("model");

    if (!id) {
      continue;
    }

    const kind = attributes.get("kind");
    const features = new Set(attributes.get("features")?.split(" "));
    const modalities = parseModalities(kind, features, card);

    catalog.set(id, {
      name: card
        .match(/\*\*\[([^\]]+)\]/)?.[1]
        ?.replace(/ \(deprecated\)$/, ""),
      open_weights: openWeightPages.has(attributes.get("id")) || undefined,
      features: compactObject({
        attachment: hasAttachmentSupport(modalities?.input),
        reasoning: features.has("reasoning") || undefined,
        tool_call: features.has("tools") || undefined,
        structured_output: features.has("structured") || undefined,
      }),
      pricing: kind === "ocr" ? undefined : parseEuPricing(id, card),
      limit: compactObject({
        context: parseScaledNumber(attributes.get("context") ?? ""),
      }),
      modalities,
    });
  }

  if (catalog.size === 0) {
    throw new Error("Munito AI (EU) catalog contained no models");
  }

  return catalog;
}

export const munitoEuProvider: ProviderDefinition = {
  name: "munito-eu",
  outputDirectory: "data/providers/munito-eu/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Munito AI (EU) API error",
    });

    progress?.tick(
      `api.eu.munito.ai/inference/v1/models (${response.data.length})`,
      true,
    );

    const catalog = parseCatalog(
      await fetchText(catalogUrl, {
        label: "Munito AI (EU) model catalog error",
      }),
    );

    progress?.tick(`docs.munito.ai/models.md (${catalog.size})`, true);

    return response.data.map((model) => {
      const documented = catalog.get(model.id);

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
