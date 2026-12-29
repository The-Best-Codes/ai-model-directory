import * as cheerio from "cheerio";
import type Decimal from "decimal.js";
import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelModality } from "../schema.ts";
import { allModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const docsBaseUrl = "https://developer.ant-ling.com/en/docs";
const weightsUrl =
  "https://huggingface.co/api/models?author=inclusionAI&limit=1000";

const endpoints: {
  path: string;
  input: ModelModality[];
  output: ModelModality[];
}[] = [
  { path: "chat/openai", input: ["text"], output: ["text"] },
  { path: "audio/asr", input: ["audio"], output: ["text"] },
  { path: "audio/tts", input: ["text"], output: ["audio"] },
  { path: "image/generations", input: ["text"], output: ["image"] },
  { path: "image/edits", input: ["text", "image"], output: ["image"] },
];

const weightsSchema = z.array(z.object({ id: z.string() })).min(1);

type TableRow = Record<string, cheerio.Cheerio<any>>;

function parseTables(html: string): TableRow[][] {
  const $ = cheerio.load(html);

  return $("table")
    .toArray()
    .map((table) => {
      const headers = $(table)
        .find("tr")
        .first()
        .children()
        .map((_, cell) => $(cell).text().trim().toLowerCase())
        .get()
        .map((header, index, all) =>
          header === "unit" && index > 0 ? `${all[index - 1]} unit` : header,
        );

      return $(table)
        .find("tr")
        .slice(1)
        .toArray()
        .map((row) =>
          Object.fromEntries(
            $(row)
              .children()
              .toArray()
              .map((cell, index) => [headers[index] ?? "", $(cell)]),
          ),
        );
    });
}

function currentPrice(
  cell: cheerio.Cheerio<any> | undefined,
  exchangeRate: Decimal,
): number | undefined {
  const text = cell?.text().trim() ?? "";

  if (!cell || !/\d/.test(text)) return undefined;
  if (!text.startsWith("¥")) {
    throw new Error(`Ant Ling pricing is not in CNY: ${text}`);
  }

  const discounted = cell.find("span").last().text();
  const value = parseScaledNumber((discounted || text).replaceAll("¥", ""));

  return convertCurrencyAmount(value, exchangeRate);
}

function columnStartingWith(row: TableRow, prefix: string) {
  return Object.entries(row).find(([header]) => header.startsWith(prefix))?.[1];
}

function parseEndpoint(html: string, endpoint: (typeof endpoints)[number]) {
  const $ = cheerio.load(html);
  const section = $("h3#model").nextUntil("h3");
  const ids = section
    .find("li")
    .filter((_, item) => /^Options:/.test($(item).text().trim()))
    .find("code")
    .map((_, code) => $(code).text().trim())
    .get();

  if (ids.length === 0) {
    throw new Error(`Ant Ling ${endpoint.path} model options not found`);
  }

  const thinkingSeries = [
    ...$("h3#thinking")
      .nextUntil("h3")
      .text()
      .matchAll(/(\d+\.\d+) series/g),
  ].map((match) => match[1]);

  return ids.map((id) => {
    const accepted = section
      .find("li")
      .filter((_, item) => $(item).find("strong").first().text() === id)
      .text()
      .match(/accepts (.*?)(?: and returns| with |\.)/)?.[1];

    return {
      id,
      input: accepted
        ? allModalities.filter((modality) => accepted.includes(modality))
        : endpoint.input,
      output: endpoint.output,
      temperature: $("h3#temperature").length > 0 || undefined,
      toolCall:
        (id.startsWith("Ling-") && $("h3#tools").length > 0) || undefined,
      thinking:
        thinkingSeries.some((series) => id.startsWith(`Ling-${series}-`)) ||
        undefined,
    };
  });
}

function parseOutputLimit(html: string, id: string): number | undefined {
  const $ = cheerio.load(html);
  const details = $("h3")
    .filter((_, heading) => $(heading).text().trim() === id)
    .nextUntil("h2, h3")
    .text();

  return parseScaledNumber(
    details.match(/maximum output length is (\S+?)\./)?.[1] ?? "",
  );
}

export const antLingProvider: ProviderDefinition = {
  name: "ant-ling",
  outputDirectory: "data/providers/ant-ling/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", endpoints.length + 4);

    const fetchDocs = async (path: string) => {
      const url = `${docsBaseUrl}/${path}`;
      const html = await fetchText(url, {
        label: `Ant Ling ${path} docs error`,
      });
      progress?.tick(url, true);
      return html;
    };

    const exchangeRate = await fetchCurrencyExchangeRate("cny", "usd");
    progress?.tick(`cny->usd exchange rate (${exchangeRate.toString()})`, true);

    const weights = new Set(
      (
        await fetchJson(weightsUrl, {
          schema: weightsSchema,
          label: "Ant Ling open weights error",
        })
      ).map((model) => model.id),
    );
    progress?.tick(`${weightsUrl} (${weights.size})`, true);

    const pricingTable = parseTables(await fetchDocs("models/price"))[0] ?? [];
    const pricing = new Map(
      pricingTable
        .filter((row) => /token/i.test(row["input price unit"]?.text() ?? ""))
        .map((row) => [row.model?.text().trim() ?? "", row]),
    );

    if (pricing.size === 0) throw new Error("Ant Ling pricing table not found");

    const overviewHtml = await fetchDocs("models/ling");
    const overview = new Map(
      parseTables(overviewHtml)
        .find((table) => table.some((row) => row.context))
        ?.map((row) => [row.model?.text().trim() ?? "", row]),
    );

    if (overview.size === 0) throw new Error("Ant Ling model table not found");

    const models = new Map<string, ReturnType<typeof parseEndpoint>[number]>();

    for (const endpoint of endpoints) {
      const html = await fetchDocs(`api-reference/${endpoint.path}`);

      for (const model of parseEndpoint(html, endpoint)) {
        models.set(model.id, model);
      }
    }

    const unlisted = [...pricing.keys()].filter((id) => !models.has(id));

    if (unlisted.length > 0) {
      throw new Error(
        `Ant Ling priced models missing from API docs: ${unlisted.join(", ")}`,
      );
    }

    return [...models.values()].map((model) => {
      const details = overview.get(model.id);
      const priceRow = pricing.get(model.id);

      return compactObject({
        id: model.id,
        open_weights: weights.has(`inclusionAI/${model.id}`) || undefined,
        limit: compactObject({
          context: parseScaledNumber(details?.context?.text() ?? ""),
          output: parseOutputLimit(overviewHtml, model.id),
        }),
        modalities: { input: model.input, output: model.output },
        features: compactObject({
          attachment: hasAttachmentSupport(model.input),
          reasoning:
            model.thinking ||
            /hybrid reasoning/i.test(details?.positioning?.text() ?? "") ||
            undefined,
          tool_call: model.toolCall,
          temperature: model.temperature,
        }),
        pricing: priceRow
          ? compactObject({
              input: currentPrice(
                columnStartingWith(priceRow, "input"),
                exchangeRate,
              ),
              output: currentPrice(
                columnStartingWith(priceRow, "output"),
                exchangeRate,
              ),
              cache_read: currentPrice(
                columnStartingWith(priceRow, "cache read"),
                exchangeRate,
              ),
            })
          : undefined,
      });
    });
  },
};
