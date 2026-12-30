import { z } from "zod";

import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const catalogUrl = "https://www.together.ai/models";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  type: z.string().optional(),
  display_name: z.string().optional(),
  context_length: z.number().nullish(),
  pricing: z
    .object({
      input: z.number().nullish(),
      output: z.number().nullish(),
      cached_input: z.number().nullish().optional(),
    })
    .nullish(),
});

const responseSchema = z.array(apiModelSchema);

export function parseModelDocs(
  markdown: string,
): Map<string, Omit<ModelRecord, "id">> {
  const result = new Map<string, Omit<ModelRecord, "id">>();
  for (const section of markdown.split(/^## /m)) {
    if (!/^(Chat|Vision) models\b/.test(section)) continue;
    for (const table of markdownTables(section)) {
      const headers = table[0] ?? [];
      const idIndex = headers.indexOf("API model string");
      if (idIndex < 0) continue;
      for (const row of table.slice(1)) {
        const field = (name: string) => row[headers.indexOf(name)];
        const id = row[idIndex];
        if (!id) continue;
        const support = (name: string) =>
          field(name) === "Yes"
            ? true
            : field(name) === "No"
              ? false
              : undefined;
        const input: ModelModality[] = section.startsWith("Vision")
          ? ["text", "image"]
          : ["text"];
        const previous = result.get(id);
        result.set(
          id,
          compactObject({
            name: field("Model name"),
            features: {
              ...previous?.features,
              ...compactObject({
                tool_call: support("Function calling"),
                structured_output: support("Structured outputs"),
              }),
            },
            pricing: {
              ...previous?.pricing,
              ...compactObject({
                input: parseScaledNumber(
                  field("Input pricing (per 1M tokens)") ?? "",
                ),
                output: parseScaledNumber(
                  field("Output pricing (per 1M tokens)") ?? "",
                ),
                cache_read: parseScaledNumber(
                  field("Cached input pricing (per 1M tokens)") ?? "",
                ),
              }),
            },
            limit: compactObject({
              context: integerGreaterThanZero(
                parseScaledNumber(field("Context length") ?? ""),
              ),
            }),
            modalities: { input, output: ["text" as const] },
          }),
        );
      }
    }
  }
  return result;
}

async function fetchDocumentation(): Promise<
  Map<string, Omit<ModelRecord, "id">>
> {
  const documentation = parseModelDocs(
    await fetchText("https://docs.together.ai/docs/serverless/models.md", {
      label: "Together AI model docs error",
    }),
  );
  if (documentation.size === 0) {
    throw new Error("Together AI serverless models table was not found");
  }
  return documentation;
}

export function parseCatalogTags(markdown: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const card of markdown.split(/^!\[/m).slice(1)) {
    const lines = card.split("\n").map((line) => line.trim());
    const id = lines.find((line) => /^[\w.-]+\/[\w.-]+$/.test(line));
    if (id) {
      result.set(id, new Set([...(result.get(id) ?? []), ...lines]));
    }
  }
  return result;
}

async function fetchCatalogTags(): Promise<Map<string, Set<string>>> {
  const pages = new Map<string, string>();
  let url: string | undefined = catalogUrl;
  try {
    while (url && !pages.has(url)) {
      const page: string = await fetchText(url, {
        headers: { Accept: "text/markdown" },
        label: "Together AI model catalog error",
      });
      pages.set(url, page);
      url = page.match(
        /Next Page\]\((https:\/\/www\.together\.ai\/models\?[^)\s]+)\)/,
      )?.[1];
    }
  } catch {
    return new Map();
  }
  return parseCatalogTags([...pages.values()].join("\n"));
}

function inferModalities(type: string | undefined): {
  input?: ModelModality[];
  output?: ModelModality[];
} {
  const normalized = type?.trim().toLowerCase();

  if (!normalized) {
    return {};
  }

  if (
    normalized.includes("transcription") ||
    normalized.includes("transcribe") ||
    normalized.includes("speech-to-text")
  ) {
    return { input: ["audio"], output: ["text"] };
  }

  if (
    normalized.includes("text-to-speech") ||
    normalized.includes("speech") ||
    normalized.includes("audio")
  ) {
    return { input: ["text"], output: ["audio"] };
  }

  if (normalized.includes("image")) {
    return { input: ["text"], output: ["image"] };
  }

  if (normalized.includes("embedding") || normalized.includes("rerank")) {
    return { input: ["text"] };
  }

  if (
    normalized.includes("chat") ||
    normalized.includes("code") ||
    normalized.includes("language") ||
    normalized.includes("moderation") ||
    normalized.includes("completion")
  ) {
    return { input: ["text"], output: ["text"] };
  }

  return {};
}

export const togetheraiProvider: ProviderDefinition = {
  name: "togetherai",
  outputDirectory: "data/providers/togetherai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const [response, documentation, catalogTags] = await Promise.all([
      fetchJson("https://api.together.ai/v1/models", {
        schema: responseSchema,
        headers: withBearerToken(process.env.TOGETHER_API_KEY),
        label: "Together AI API error",
      }),
      fetchDocumentation(),
      fetchCatalogTags(),
    ]);

    if (response.length === 0) {
      throw new Error("Together AI API returned no models");
    }

    progress?.tick(`api.together.ai/v1/models (${response.length})`, true);

    return response.map((model) => {
      const details = documentation.get(model.id);
      const tags = catalogTags.get(model.id);
      const modalities = {
        ...inferModalities(model.type),
        ...details?.modalities,
      };
      if (tags?.has("Vision")) {
        modalities.input = ["text", "image"];
      }
      const hasAttachments = modalities.input?.some(
        (modality) => modality !== "text",
      );
      const isAudioModel = [
        ...(modalities.input ?? []),
        ...(modalities.output ?? []),
      ].includes("audio");
      const isTextOutput = modalities.output?.includes("text");

      return compactObject({
        id: model.id,
        name: model.display_name || details?.name || model.id,
        release_date:
          model.created > 0
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        features: compactObject({
          ...details?.features,
          attachment: isTextOutput
            ? hasAttachments || undefined
            : hasAttachments,
          reasoning: tags?.has("Reasoning") || undefined,
        }),
        pricing: details
          ? compactObject({
              input:
                nonNegativeNumber(model.pricing?.input) ??
                details.pricing?.input,
              output:
                nonNegativeNumber(model.pricing?.output) ??
                details.pricing?.output,
              cache_read:
                nonNegativeNumber(model.pricing?.cached_input) ??
                details.pricing?.cache_read,
            })
          : undefined,
        limit: compactObject({
          context: isAudioModel
            ? undefined
            : (integerGreaterThanZero(model.context_length) ??
              details?.limit?.context),
        }),
        modalities: compactObject(modalities),
      });
    });
  },
};
