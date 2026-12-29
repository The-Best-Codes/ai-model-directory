import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import { parseScaledNumber } from "../lib/docs.ts";
import type { ProviderDefinition } from "./types.ts";

const docsBaseUrl = "https://www.ibm.com/docs/en/SSYOK8/wsj";

const inferenceFunctions = new Set([
  "text_chat",
  "text_generation",
  "image_chat",
  "embedding",
  "rerank",
]);

const apiModelSchema = z.object({
  model_id: z.string(),
  label: z.string().nullish(),
  source: z.string().nullish(),
  short_description: z.string().nullish(),
  input_tier: z.string().nullish(),
  output_tier: z.string().nullish(),
  task_ids: z.array(z.string()).nullish(),
  functions: z.array(z.object({ id: z.string() })),
  model_limits: z
    .object({ max_sequence_length: z.number().nullish() })
    .nullish(),
  lifecycle: z.array(
    z.object({ id: z.string(), start_date: z.string().nullish() }),
  ),
});

const responseSchema = z.object({ resources: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isWithdrawn(model: ApiModel, today: string) {
  return model.lifecycle.some(
    (entry) =>
      entry.id === "withdrawn" &&
      entry.start_date !== null &&
      entry.start_date !== undefined &&
      entry.start_date <= today,
  );
}

function parseTableRows(html: string) {
  return (html.match(/<table\b[\s\S]*?<\/table>/g) ?? []).flatMap((table) => {
    const [header = [], ...rows] = (
      table.match(/<tr\b[\s\S]*?<\/tr>/g) ?? []
    ).map((row) =>
      [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map(
        (cell) => cell[1] ?? "",
      ),
    );
    const names = header.map(cellText);

    return rows.map(
      (row) => new Map(names.map((name, index) => [name, row[index] ?? ""])),
    );
  });
}

function cellText(html: string) {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pricePerThousandTokens(value: string | undefined) {
  const price = parseScaledNumber(cellText(value ?? ""));

  return price === undefined
    ? undefined
    : new Decimal(price).mul(1_000).toNumber();
}

function parseTierPrices(html: string) {
  const prices = new Map<string, number>();

  for (const row of parseTableRows(html)) {
    const tier = row.get("Model pricing tier");
    const price = pricePerThousandTokens(
      row.get("Price per RU in USD (IBM Cloud)"),
    );

    if (tier && row.get("Resource type") === "Tokens" && price !== undefined) {
      prices.set(cellText(tier).toLowerCase().replace(" ", "_"), price);
    }
  }

  if (prices.size === 0) {
    throw new Error("watsonx.ai billing page contained no token pricing tiers");
  }

  return prices;
}

function modelBaseName(id: string) {
  return id.slice(id.lastIndexOf("/") + 1);
}

function parseSupportedModels(html: string) {
  const models = new Map(
    parseTableRows(html).flatMap((row) => {
      const id = cellText(row.get("API model ID") ?? "");
      const input = row.get("Input price (USD/1,000 tokens)");

      return id && input !== undefined
        ? [
            [
              modelBaseName(id),
              {
                input: pricePerThousandTokens(input),
                output: pricePerThousandTokens(
                  row.get("Output price (USD/1,000 tokens)"),
                ),
                context: parseScaledNumber(
                  cellText(
                    row.get("Context window (input + output tokens)") ?? "",
                  ),
                ),
                detailsAnchor: row
                  .get("Model name")
                  ?.match(/fm-models-details\.html#([\w-]+)"/)?.[1],
              },
            ] as const,
          ]
        : [];
    }),
  );

  if (models.size === 0) {
    throw new Error("watsonx.ai supported models page contained no models");
  }

  return models;
}

function parseOutputLimits(html: string) {
  return new Map(
    html.split(/<h3 id="/).flatMap((section) => {
      const limit = cellText(section).match(
        /maximum new tokens[^.]*?limited to ([\d,]+)/,
      )?.[1];

      return limit
        ? [
            [
              section.slice(0, section.indexOf('"')),
              parseScaledNumber(limit),
            ] as const,
          ]
        : [];
    }),
  );
}

export const watsonxProvider: ProviderDefinition = {
  name: "watsonx",
  outputDirectory: "data/providers/watsonx/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const [response, billingHtml, supportedModelsHtml, detailsHtml] =
      await Promise.all([
        fetchJson(
          "https://us-south.ml.cloud.ibm.com/ml/v1/foundation_model_specs?version=2025-06-01&limit=200",
          { schema: responseSchema, label: "watsonx.ai model specs API error" },
        ),
        fetchText(
          `${docsBaseUrl}/getting-started/wxai-runtime-plans-genai.html`,
          { label: "watsonx.ai billing page error" },
        ),
        fetchText(`${docsBaseUrl}/analyze-data/fm-models.html`, {
          label: "watsonx.ai supported models page error",
        }),
        fetchText(`${docsBaseUrl}/analyze-data/fm-models-details.html`, {
          label: "watsonx.ai model details page error",
        }).catch(() => ""),
      ]);
    const tierPrices = parseTierPrices(billingHtml);
    const supportedModels = parseSupportedModels(supportedModelsHtml);
    const outputLimits = parseOutputLimits(detailsHtml);

    const today = new Date().toISOString().slice(0, 10);
    const models = response.resources.filter(
      (model) =>
        !isWithdrawn(model, today) &&
        model.functions.some((entry) => inferenceFunctions.has(entry.id)),
    );

    if (models.length === 0) {
      throw new Error("watsonx.ai model specs API returned no usable models");
    }

    progress?.tick(
      `us-south.ml.cloud.ibm.com/ml/v1/foundation_model_specs (${models.length})`,
      true,
    );

    return models.map((model) => {
      const functions = new Set(model.functions.map((entry) => entry.id));
      const chat =
        functions.has("text_chat") || functions.has("text_generation");
      const vision = functions.has("image_chat");
      const documented = supportedModels.get(modelBaseName(model.model_id));

      return compactObject({
        id: model.model_id,
        name: model.label ?? model.model_id,
        release_date: timestampFromDateInput(
          model.lifecycle.find((entry) => entry.id === "available")?.start_date,
        ),
        open_weights:
          model.source === "Hugging Face" ||
          /\bopen-weights?\b/i.test(model.short_description ?? "") ||
          undefined,
        features: chat
          ? compactObject({
              attachment: vision,
              tool_call:
                model.task_ids?.includes("function_calling") || undefined,
            })
          : undefined,
        pricing: compactObject({
          input: tierPrices.get(model.input_tier ?? "") ?? documented?.input,
          output: chat
            ? (tierPrices.get(model.output_tier ?? "") ?? documented?.output)
            : undefined,
        }),
        limit: compactObject({
          context:
            integerGreaterThanZero(model.model_limits?.max_sequence_length) ??
            documented?.context,
          output: outputLimits.get(documented?.detailsAnchor ?? ""),
        }),
        modalities: chat
          ? {
              input: vision
                ? ["text" as const, "image" as const]
                : ["text" as const],
              output: ["text" as const],
            }
          : undefined,
      });
    });
  },
};
