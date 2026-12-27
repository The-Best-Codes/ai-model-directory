import { z } from "zod";
import * as cheerio from "cheerio";
import Decimal from "decimal.js";

import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { extractJsonArray, parseScaledNumber } from "../lib/docs.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { hasAnyString } from "./helpers.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  name: z.string(),
  endpoints: z.array(z.string()).default([]),
  context_length: z.number().nullish(),
  features: z.array(z.string()).nullish(),
  sampling_defaults: z
    .object({
      temperature: z.number().optional(),
    })
    .nullish(),
});

const responseSchema = z.object({
  models: z.array(apiModelSchema),
  next_page_token: z.string().nullish(),
});

const huggingFaceSchema = z.array(
  z.object({ id: z.string(), tags: z.array(z.string()).default([]) }),
);

type DocInfo = Omit<ModelRecord, "id"> & { live?: boolean };

const endpointInputs: Record<string, ModelModality[]> = {
  "Audio Transcriptions": ["audio"],
  Parse: ["image"],
};

const textOutputEndpoints = new Set(["Audio Transcriptions", "Chat", "Parse"]);

export function parseModelTable(html: string): Map<string, DocInfo> {
  const $ = cheerio.load(html);
  const result = new Map<string, DocInfo>();
  $("table").each((_, table) => {
    const rows = $(table).find("tr").toArray();
    const headers = $(rows[0])
      .find("th, td")
      .toArray()
      .map((cell) => $(cell).text().trim());
    if (!headers.includes("Model Name") || !headers.includes("Endpoints"))
      return;
    for (const row of rows.slice(1)) {
      const cells = $(row)
        .find("td")
        .toArray()
        .map((cell) => $(cell).text().trim());
      const field = (name: string) => cells[headers.indexOf(name)];
      const id = field("Model Name");
      if (!id) continue;
      const modality = field("Modality") ?? field("Modalities");
      const input: ModelModality[] | undefined = modality
        ? [
            ...(/text/i.test(modality) ? (["text"] as const) : []),
            ...(/image/i.test(modality) ? (["image"] as const) : []),
            ...(/PDF/i.test(modality) ? (["file"] as const) : []),
          ]
        : undefined;
      const endpoints = field("Endpoints");
      result.set(
        id,
        compactObject({
          live: field("Status") === "Live",
          limit: compactObject({
            context: integerGreaterThanZero(
              parseScaledNumber(field("Context Length") ?? ""),
            ),
            output: integerGreaterThanZero(
              parseScaledNumber(field("Maximum Output Tokens") ?? ""),
            ),
          }),
          modalities: compactObject({
            input: input ?? (endpoints ? endpointInputs[endpoints] : undefined),
            output:
              endpoints && textOutputEndpoints.has(endpoints)
                ? (["text"] as ModelModality[])
                : undefined,
          }),
        }),
      );
    }
  });
  return result;
}

const pricingModelSchema = z.object({
  modelName: z.string(),
  per: z.string().optional(),
  pricings: z
    .array(
      z.object({
        inputLabel: z.string().optional(),
        inputPrice: z.number().optional(),
        outputLabel: z.string().optional(),
        outputPrice: z.number().optional(),
        overridePer: z.string().optional(),
      }),
    )
    .optional(),
});

export function parsePricingPage(
  html: string,
): Map<string, ModelRecord["pricing"]> {
  const $ = cheerio.load(html);
  const result = new Map<string, ModelRecord["pricing"]>();
  const payloads = $("script")
    .toArray()
    .flatMap((node) => {
      const match = $(node)
        .text()
        .match(/self\.__next_f\.push\(\[1,("[\s\S]*")\]\)/)?.[1];
      try {
        return match ? [JSON.parse(match) as string] : [];
      } catch {
        return [];
      }
    });
  for (const payload of payloads) {
    const key = '"pricingGroups":';
    const start = payload.indexOf(key);
    if (start < 0) continue;
    const groups = z
      .array(z.object({ models: z.array(pricingModelSchema).optional() }))
      .safeParse(extractJsonArray(payload, start + key.length));
    if (!groups.success) continue;
    for (const model of groups.data.flatMap((group) => group.models ?? [])) {
      if (model.per !== "1M tokens") continue;
      const pricing: NonNullable<ModelRecord["pricing"]> = {};
      for (const entry of model.pricings ?? []) {
        if (entry.overridePer && entry.overridePer !== "1M tokens") continue;
        if (entry.inputLabel === "Input" || entry.inputLabel === "Cost")
          pricing.input = nonNegativeNumber(entry.inputPrice);
        if (entry.outputLabel === "Output")
          pricing.output = nonNegativeNumber(entry.outputPrice);
      }
      if (Object.values(pricing).some((value) => value !== undefined))
        result.set(model.modelName.toLowerCase(), compactObject(pricing));
    }
  }
  if (result.size === 0) throw new Error("Cohere pricing page had no prices");
  const legacyPrices = $("body")
    .text()
    .matchAll(
      /(Command R\+? \d{2}-\d{4}|Aya Expanse) (?:pricing is|models \([^)]*\) on the API are charged at) \$([\d.]+)\/1M tokens for input and \$([\d.]+)\/1M tokens for output/g,
    );
  for (const [, name, input, output] of legacyPrices) {
    if (name)
      result.set(name.toLowerCase(), {
        input: nonNegativeNumber(Number(input)),
        output: nonNegativeNumber(Number(output)),
      });
  }
  return result;
}

function pricingFor(
  id: string,
  pricing: Map<string, ModelRecord["pricing"]>,
): ModelRecord["pricing"] {
  const date = id.match(/-(\d{2}-\d{4})$/)?.[1];
  const label = id
    .replace(/-\d{2}-\d{4}$/, "")
    .replace(/^c4ai-(aya-.+)-\d+b$/, "$1")
    .replace(/-v(\d+)\.0\b/, "-$1")
    .replace(/-plus$/, "+")
    .replaceAll("-", " ");
  return pricing.get(`${label} ${date}`) ?? pricing.get(label);
}

export function parseReleaseDates(rss: string): Map<string, string> {
  const $ = cheerio.load(rss, { xml: true });
  const result = new Map<string, string>();
  $("item").each((_, item) => {
    if (/deprecat|retire/i.test($(item).find("title").text())) return;
    const date = timestampFromDateInput($(item).find("pubDate").text());
    const content = cheerio.load($(item).find("content\\:encoded").text());
    for (const code of content("code").toArray()) {
      const id = content(code).text().trim();
      const known = result.get(id);
      if (date && (!known || Number(date) < Number(known)))
        result.set(id, date);
    }
  });
  return result;
}

function weightsKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/^c4ai-/, "")
    .replace(/-(?:w4a\d+|fp8|bf16)$/, "");
}

async function fetchReleaseDates(): Promise<Map<string, string>> {
  try {
    return parseReleaseDates(
      await fetchText("https://docs.cohere.com/changelog.rss", {
        label: "Cohere changelog error",
      }),
    );
  } catch {
    return new Map();
  }
}

async function fetchOpenWeights(): Promise<Set<string>> {
  try {
    const repositories = await fetchJson(
      "https://huggingface.co/api/models?author=CohereLabs&limit=1000",
      { schema: huggingFaceSchema, label: "Hugging Face API error" },
    );
    return new Set(
      repositories
        .filter(({ tags }) => tags.some((tag) => tag.startsWith("license:")))
        .map(({ id }) => weightsKey(id.replace("CohereLabs/", ""))),
    );
  } catch {
    return new Set();
  }
}

async function fetchDocumentation() {
  const [html, prices, releaseDates, openWeights] = await Promise.all([
    fetchText("https://docs.cohere.com/docs/models", {
      label: "Cohere model docs error",
    }),
    fetchText("https://cohere.com/pricing", { label: "Cohere pricing error" }),
    fetchReleaseDates(),
    fetchOpenWeights(),
  ]);
  const models = parseModelTable(html);
  const pricing = parsePricingPage(prices);
  if (models.size === 0) throw new Error("Cohere model docs had no models");
  return { models, pricing, releaseDates, openWeights };
}

function contextLimit(
  api: number | undefined,
  documented: number | undefined,
): number | undefined {
  if (!api || !documented) return api ?? documented;
  const upperBound = new Decimal(documented).div(1000).mul(1024);
  return api >= documented && upperBound.gte(api) ? api : documented;
}

function inferModalities(
  endpoints: readonly string[],
  features: readonly string[] | null | undefined,
): { input?: ModelModality[]; output?: ModelModality[] } {
  if (endpoints.includes("transcriptions")) {
    return { input: ["audio"], output: ["text"] };
  }

  if (endpoints.includes("embed_image")) {
    return { input: ["image"] };
  }

  if (endpoints.includes("embed")) {
    return { input: ["text"] };
  }

  if (features?.includes("vision")) {
    return { input: ["text", "image"], output: ["text"] };
  }

  if (
    endpoints.includes("chat") ||
    endpoints.includes("generate") ||
    endpoints.includes("summarize")
  ) {
    return { input: ["text"], output: ["text"] };
  }

  return {};
}

export const cohereProvider: ProviderDefinition = {
  name: "cohere",
  outputDirectory: "data/providers/cohere/models",
  async fetchModels(progress) {
    const apiKey = process.env.COHERE_API_KEY;

    if (!apiKey) {
      throw new Error("COHERE_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 1);

    const models: z.infer<typeof apiModelSchema>[] = [];
    let pageToken: string | undefined;
    const seen = new Set<string>();
    do {
      const url = new URL("https://api.cohere.com/v1/models");
      url.searchParams.set("page_size", "1000");
      if (pageToken) url.searchParams.set("page_token", pageToken);
      const response = await fetchJson(url, {
        schema: responseSchema,
        headers: withBearerToken(apiKey),
        label: "Cohere API error",
      });
      models.push(...response.models);
      pageToken = response.next_page_token ?? undefined;
      if (pageToken && seen.has(pageToken))
        throw new Error("Cohere API repeated a page token");
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    if (models.length === 0) throw new Error("Cohere API returned no models");

    const documentation = await fetchDocumentation();
    const listed = new Set(models.map((model) => model.name));
    for (const [name, details] of documentation.models) {
      if (details.live && !listed.has(name))
        models.push({ name, endpoints: [] });
    }

    progress?.tick(`api.cohere.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const details = documentation.models.get(model.name);
      const features = model.features?.length ? model.features : undefined;
      const modalities = {
        ...inferModalities(model.endpoints, model.features),
        ...details?.modalities,
      };
      const hasAttachments = modalities.input?.some(
        (modality) => modality !== "text",
      );

      return compactObject({
        id: model.name,
        name: model.name,
        release_date: documentation.releaseDates.get(model.name),
        open_weights: documentation.openWeights.has(weightsKey(model.name))
          ? true
          : undefined,
        pricing: pricingFor(model.name, documentation.pricing),
        features: compactObject({
          attachment: hasAttachments,
          reasoning: features ? hasAnyString(features, "reasoning") : undefined,
          tool_call: features
            ? hasAnyString(features, "tools", "strict_tools", "tool_choice")
            : undefined,
          structured_output: features
            ? hasAnyString(features, "json_mode", "json_schema")
            : undefined,
          temperature:
            model.sampling_defaults?.temperature === undefined
              ? undefined
              : true,
        }),
        limit: compactObject({
          ...details?.limit,
          context: contextLimit(
            integerGreaterThanZero(model.context_length),
            details?.limit?.context,
          ),
        }),
        modalities: compactObject(modalities),
      });
    });
  },
};
