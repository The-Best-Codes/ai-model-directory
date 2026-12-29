import Decimal from "decimal.js";
import * as cheerio from "cheerio";
import { z } from "zod";

import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";
import type { ModelRecord } from "../schema.ts";
import { mapWithConcurrency } from "../lib/async.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  prompt_text_token_price: z.number().optional(),
  cached_prompt_text_token_price: z.number().optional(),
  completion_text_token_price: z.number().optional(),
  aliases: z.array(z.string()).optional(),
  capabilities: z
    .object({ reasoning_effort: z.array(z.string()).nullish() })
    .nullish(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

const apiBaseUrl = "https://api.grok.com/v1";
const docsUrl = "https://docs.grok.com/developers/models";
const modelEndpoints = [
  "language-models",
  "image-generation-models",
  "video-generation-models",
] as const;

const publicModelSchema = z.object({
  name: z.string(),
  maxPromptLength: z.number().optional(),
  features: z
    .object({
      functionCalling: z.boolean().optional(),
      structuredOutputs: z.boolean().optional(),
      reasoning: z.boolean().optional(),
    })
    .optional(),
});

const publicAudioModelSchema = z.object({
  name: z.string(),
  inputModalities: z.array(z.string()).optional(),
  outputModalities: z.array(z.string()).optional(),
  endpoints: z.array(z.object({ endpoint: z.string() })).optional(),
});

const publicCatalogSchema = z.object({
  clusterConfigs: z
    .array(
      z.object({
        languageModels: z.array(publicModelSchema).optional(),
        audioModels: z.array(publicAudioModelSchema).optional(),
      }),
    )
    .min(1),
});

export function parsePublicCatalog(
  html: string,
): z.infer<typeof publicCatalogSchema> {
  const $ = cheerio.load(html);
  const script = $("script")
    .toArray()
    .map((node) => $(node).text())
    .find((text) =>
      text.trim().startsWith("globalThis.__XAI_PUBLIC_MODELS__="),
    );
  if (!script) throw new Error("xAI public model catalog was not found");
  return publicCatalogSchema.parse(
    JSON.parse(
      script
        .slice(script.indexOf("=") + 1)
        .trim()
        .replace(/;$/, ""),
    ),
  );
}

export function parsePublicModels(
  catalog: z.infer<typeof publicCatalogSchema>,
): Map<string, Omit<ModelRecord, "id">> {
  const result = new Map<string, Omit<ModelRecord, "id">>();
  for (const cluster of catalog.clusterConfigs) {
    for (const model of cluster.languageModels ?? []) {
      if (result.has(model.name)) continue;
      result.set(
        model.name,
        compactObject({
          features: compactObject({
            reasoning: model.features?.reasoning,
            tool_call: model.features?.functionCalling,
            structured_output: model.features?.structuredOutputs,
          }),
          limit: compactObject({
            input: integerGreaterThanZero(model.maxPromptLength),
          }),
        }),
      );
    }
  }
  return result;
}

export function parseAudioModels(
  catalog: z.infer<typeof publicCatalogSchema>,
): ModelRecord[] {
  const models = new Map<string, ModelRecord>();
  for (const cluster of catalog.clusterConfigs) {
    for (const model of cluster.audioModels ?? []) {
      const acceptsModelId = model.endpoints?.some(
        ({ endpoint }) => endpoint !== "TTS",
      );
      if (!acceptsModelId || models.has(model.name)) continue;
      models.set(model.name, {
        id: model.name,
        name: model.name,
        modalities: compactObject({
          input: filterModalities(model.inputModalities),
          output: filterModalities(model.outputModalities),
        }),
      });
    }
  }
  return [...models.values()];
}

export function parseModelIndex(markdown: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const table of markdownTables(markdown)) {
    if (table[0]?.[1] !== "Context") continue;
    for (const row of table.slice(1)) {
      const id = row[0]?.replace(/\s+\(.*$/, "");
      const context = parseScaledNumber(row[1] ?? "");
      if (id && context !== undefined) result.set(id, context);
    }
  }
  return result;
}

async function fetchPublicModels(): Promise<{
  details: Map<string, Omit<ModelRecord, "id">>;
  audioModels: ModelRecord[];
}> {
  const [html, markdown] = await Promise.all([
    fetchText(docsUrl, { label: "xAI public models error" }),
    fetchText(`${docsUrl}.md`, { label: "xAI model index error" }),
  ]);
  const catalog = parsePublicCatalog(html);
  const details = parsePublicModels(catalog);
  for (const [id, context] of parseModelIndex(markdown)) {
    const previous = details.get(id);
    details.set(id, { ...previous, limit: { ...previous?.limit, context } });
  }
  const cutoff = markdown.match(
    /knowledge cut[- ]?off date of ([\w. -]+?) is ([A-Za-z]+ \d{4})/i,
  );
  if (cutoff?.[1] && cutoff[2]) {
    const id = cutoff[1].toLowerCase().replace(/\s+/g, "-");
    details.set(id, {
      ...details.get(id),
      knowledge_cutoff: documentationTimestamp(cutoff[2]),
    });
  }
  return { details, audioModels: parseAudioModels(catalog) };
}

export function parseModelDocs(markdown: string): Omit<ModelRecord, "id"> {
  const cutoff = markdown.match(
    /knowledge cut[- ]?off(?: date)?(?: of [\w.-]+)? is ([A-Za-z]+ \d{4})/i,
  )?.[1];
  const support = (label: string): boolean | undefined => {
    const value = markdown.match(
      new RegExp(`\\*\\*${label}:\\*\\*\\s*(Yes|No)\\b`, "i"),
    )?.[1];
    return value ? value.toLowerCase() === "yes" : undefined;
  };
  return compactObject({
    knowledge_cutoff: documentationTimestamp(cutoff),
    features: compactObject({
      reasoning: support("Reasoning"),
      tool_call: support("Function calling"),
      structured_output: support("Structured outputs"),
    }),
    limit: compactObject({
      context: integerGreaterThanZero(
        parseScaledNumber(
          markdown.match(/\*\*Context window:\*\*\s*([^\n]+)/)?.[1] ?? "",
        ),
      ),
    }),
  });
}

function tokenPriceToMillion(
  value: number | null | undefined,
): number | undefined {
  const normalized = nonNegativeNumber(value);
  return normalized === undefined
    ? undefined
    : new Decimal(normalized).div(10000).toNumber();
}

export const xaiProvider: ProviderDefinition = {
  name: "xai",
  outputDirectory: "data/providers/xai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", modelEndpoints.length);

    const [responses, { details, audioModels }] = await Promise.all([
      Promise.all(
        modelEndpoints.map(async (endpoint) => {
          const label = `xAI ${endpoint} API error`;
          const { models } = await fetchJson(`${apiBaseUrl}/${endpoint}`, {
            schema: responseSchema,
            headers: withBearerToken(process.env.XAI_API_KEY),
            label,
          }).catch((error: unknown) => {
            const isForbiddenMediaEndpoint =
              endpoint !== "language-models" &&
              error instanceof Error &&
              error.message.startsWith(`${label}: 403`);

            if (isForbiddenMediaEndpoint) return { models: [] };
            throw error;
          });
          progress?.tick(`${endpoint} (${models.length})`, true);
          return models;
        }),
      ),
      fetchPublicModels(),
    ]);
    const apiModels = responses.flat();

    if (responses[0]?.length === 0) {
      throw new Error("xAI API returned no language models");
    }

    progress?.beginPhase("scraping", apiModels.length);
    const records = await mapWithConcurrency(apiModels, 4, async (model) => {
      const detail =
        details.get(model.id) ??
        model.aliases?.map((id) => details.get(id)).find(Boolean);
      let docs: Omit<ModelRecord, "id"> = {};
      try {
        docs = parseModelDocs(
          await fetchText(`${docsUrl}/${encodeURIComponent(model.id)}.md`, {
            label: "xAI model docs error",
          }),
        );
      } catch {}
      progress?.tick(model.id, true);
      const input = filterModalities(model.input_modalities);
      const output = filterModalities(model.output_modalities);
      const record = compactObject({
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        knowledge_cutoff: docs.knowledge_cutoff ?? detail?.knowledge_cutoff,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          ...detail?.features,
          ...docs.features,
          reasoning:
            docs.features?.reasoning ??
            detail?.features?.reasoning ??
            (model.capabilities?.reasoning_effort
              ? model.capabilities.reasoning_effort.some(
                  (effort) => effort !== "none",
                )
              : /non-reasoning/i.test(model.id)
                ? false
                : undefined),
        }),
        pricing: compactObject({
          input: tokenPriceToMillion(model.prompt_text_token_price),
          output: tokenPriceToMillion(model.completion_text_token_price),
          cache_read: tokenPriceToMillion(model.cached_prompt_text_token_price),
        }),
        modalities: compactObject({ input, output }),
        limit: compactObject({ ...detail?.limit, ...docs.limit }),
      });

      return [model.id, ...(model.aliases ?? [])].map((id) => ({
        id,
        ...record,
        name: id,
      }));
    });
    return [...records.flat(), ...audioModels];
  },
};
