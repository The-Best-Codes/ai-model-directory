import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import {
  extractJsonArray,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  normalizeModelId,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const docsUrl = "https://docs.baseten.co/inference/model-apis";
const pricingUrl = "https://www.baseten.co/pricing/";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number(),
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  pricing: z
    .object({
      prompt: z.string().nullish(),
      completion: z.string().nullish(),
    })
    .nullish(),
  supported_sampling_parameters: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

const huggingFaceSchema = z.object({ safetensors: z.object({}) });
const pricingRowsSchema = z.array(z.array(z.string()));

export function parseDocumentedLimits(text: string, column: string) {
  const table = markdownTables(text).find(
    ([header]) => header?.[1] === "Slug" && header.includes(column),
  );
  const limitColumn = table?.[0]?.indexOf(column) ?? -1;

  return new Map(
    table
      ?.slice(1)
      .map((row) => [row[1], parseScaledNumber(row[limitColumn] ?? "")]),
  );
}

export function parseWeightsRepositories(text: string): Map<string, string> {
  return new Map(
    [
      ...text.matchAll(
        /^\| \[[^\]]+\]\(https:\/\/huggingface\.co\/([^)]+)\) \| `([^`]+)`/gm,
      ),
    ].map(([, repository, slug]) => [slug!, repository!]),
  );
}

export function parseVideoModels(text: string): Set<string> {
  const table = markdownTables(text).find(
    ([header]) => header?.[0] === "Limit",
  );
  const videos = table?.find(([limit]) => limit === "Max videos per request");

  return new Set(
    table?.[0]
      ?.filter((_, column) => /^\d+$/.test(videos?.[column] ?? ""))
      .map(normalizeModelId),
  );
}

export function parseAudioModels(text: string): Set<string> {
  const table = markdownTables(text).find(([header]) => header?.[1] === "Slug");

  return new Set(table?.slice(1).flatMap(([, slug]) => slug ?? []));
}

function parseDollars(value: string | undefined): number | undefined {
  return parseScaledNumber(value?.replace(/^\$+/, "") ?? "");
}

export function parseCachePrices(html: string) {
  const text = html.replaceAll('\\"', '"');
  const columns = '"columns":["Model","Input","Cache input","Output"],"rows":';
  const start = text.indexOf(columns);
  const rows = pricingRowsSchema.safeParse(
    start === -1 ? [] : extractJsonArray(text, start + columns.length),
  );

  return new Map(
    (rows.data ?? []).map(([name, input, cacheRead, output]) => [
      normalizeModelId(name ?? ""),
      {
        input: parseDollars(input),
        cacheRead: parseDollars(cacheRead),
        output: parseDollars(output),
      },
    ]),
  );
}

function documentedLimit(
  reported: number | null | undefined,
  documented: number | undefined,
): number | undefined {
  const limit = integerGreaterThanZero(reported);
  const matchesRounded =
    limit !== undefined &&
    documented !== undefined &&
    Math.floor(limit / 1000) === Math.floor(documented / 1000);

  return matchesRounded ? limit : (documented ?? limit);
}

async function fetchOptionalText(url: string): Promise<string> {
  return fetchText(url, { label: "Baseten docs error" }).catch(() => "");
}

async function hasOpenWeights(repository: string): Promise<boolean> {
  return fetchJson(
    `https://huggingface.co/api/models/${repository}?expand=safetensors`,
    { schema: huggingFaceSchema, label: "Hugging Face API error" },
  ).then(
    () => true,
    () => false,
  );
}

async function fetchDocumentation(models: ApiModel[]) {
  const [overview, decisions, vision, audio, pricing] = await Promise.all(
    [
      `${docsUrl}/overview.md`,
      `${docsUrl}/decision-models.md`,
      `${docsUrl}/vision.md`,
      `${docsUrl}/audio.md`,
      pricingUrl,
    ].map(fetchOptionalText),
  );
  const repositories = parseWeightsRepositories(decisions!);
  const openWeights = await mapWithConcurrency(models, 5, async ({ id }) =>
    (await hasOpenWeights(repositories.get(id) ?? id.replace(/-Fast$/, "")))
      ? [id]
      : [],
  );

  return {
    contextLimits: parseDocumentedLimits(decisions!, "Context limit"),
    outputLimits: parseDocumentedLimits(overview!, "Max output"),
    videoModels: parseVideoModels(vision!),
    audioModels: parseAudioModels(audio!),
    cachePrices: parseCachePrices(pricing!),
    openWeights: new Set(openWeights.flat()),
  };
}

export const basetenProvider: ProviderDefinition = {
  name: "baseten",
  outputDirectory: "data/providers/baseten/models",
  async fetchModels(progress) {
    const apiKey = process.env.BASETEN_API_KEY;

    if (!apiKey) {
      throw new Error("BASETEN_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://inference.baseten.co/v1/models", {
      schema: responseSchema,
      headers: withBearerToken(apiKey),
      label: "Baseten API error",
    });

    progress?.tick(
      `inference.baseten.co/v1/models (${response.data.length})`,
      true,
    );

    const documentation = await fetchDocumentation(response.data);

    progress?.tick(
      `docs.baseten.co/model-apis (${documentation.outputLimits.size})`,
      true,
    );

    return response.data.map((model) => {
      const nameKey = normalizeModelId(model.name ?? model.id);
      const context = documentedLimit(
        model.context_length,
        documentation.contextLimits.get(model.id),
      );
      const documentedOutput = documentation.outputLimits.get(model.id);
      const input = filterModalities([
        ...(model.input_modalities ?? []),
        ...(documentation.videoModels.has(nameKey) ? ["video"] : []),
        ...(documentation.audioModels.has(model.id) ? ["audio"] : []),
      ]);
      const output = filterModalities(model.output_modalities);
      const features = model.supported_features?.length
        ? model.supported_features
        : undefined;
      const sampling = model.supported_sampling_parameters?.length
        ? model.supported_sampling_parameters
        : undefined;
      const prices = {
        input: pricePerMillion(model.pricing?.prompt),
        output: pricePerMillion(model.pricing?.completion),
      };
      const listed = documentation.cachePrices.get(nameKey);
      const listedPricesMatch =
        listed?.input === prices.input && listed?.output === prices.output;

      return compactObject({
        id: model.id,
        name: model.name || model.id,
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: documentation.openWeights.has(model.id) || undefined,
        features: compactObject({
          attachment:
            hasAttachmentSource(model.input_modalities) ??
            (features !== undefined
              ? hasAnyString(features, "vision")
              : undefined),
          reasoning:
            features !== undefined
              ? hasAnyString(features, "reasoning", "reasoning_effort")
              : undefined,
          tool_call:
            features !== undefined
              ? hasAnyString(features, "tools")
              : undefined,
          structured_output:
            features !== undefined
              ? hasAnyString(features, "structured_outputs", "json_mode")
              : undefined,
          temperature:
            sampling !== undefined
              ? hasAnyString(sampling, "temperature")
              : undefined,
        }),
        pricing: compactObject({
          ...prices,
          cache_read: listedPricesMatch ? listed?.cacheRead : undefined,
        }),
        limit: compactObject({
          context,
          output: documentedLimit(
            model.max_completion_tokens,
            context && documentedOutput && documentedOutput > context
              ? undefined
              : documentedOutput,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
