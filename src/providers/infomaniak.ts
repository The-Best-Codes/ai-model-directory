import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelModality } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const tokenBilledTypes = new Set(["llm", "embedding", "reranker"]);

const pricePattern = /([A-Z]{3})\s*([\d.,]+)\s*\/\s*1M tokens/;

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] } | undefined
> = {
  llm: { input: ["text"], output: ["text"] },
  embedding: { input: ["text"] },
  reranker: { input: ["text"] },
  image: { input: ["text"], output: ["image"] },
  stt: { input: ["audio"], output: ["text"] },
};

const catalogModelSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  maxTokenInput: z.number().nullish(),
  type: z.string(),
});

const catalogPageSchema = z.object({
  props: z.object({ models: z.array(catalogModelSchema).min(1) }),
});

type TokenPrice = { currency: string; amount: Decimal };

function parseCatalogModels($: cheerio.CheerioAPI) {
  return catalogPageSchema.parse(
    JSON.parse($('script[data-page="app"]').first().text()),
  ).props.models;
}

function parseModelCards($: cheerio.CheerioAPI) {
  const cards = new Map<string, Map<string, string>>();

  $('[class*="modelSectionWrapperModelWrapperLeft_"]').each((_, element) => {
    const title = $(element)
      .find('[class*="TitleWrapperTitle_"]')
      .first()
      .text()
      .trim();
    const attributes = new Map(
      $(element)
        .find('[class*="FeatureWrapperName_"]')
        .toArray()
        .map((name) => [$(name).text().trim(), $(name).next().text().trim()]),
    );

    if (title && attributes.size > 0) {
      cards.set(title, attributes);
    }
  });

  return cards;
}

function parseInputModalities(value: string | undefined) {
  const source = value?.match(/^(.+?)[\s-]to[\s-]text\b/i)?.[1];

  return filterModalities(source?.split("-"));
}

function parseFunctionCall(value: string | undefined) {
  if (/^yes\b/i.test(value ?? "")) return true;
  if (/^no\b/i.test(value ?? "")) return false;
  return undefined;
}

function parseMaxInputTokens(value: string | undefined) {
  return integerGreaterThanZero(Number(value?.replace(/['’,\s]/g, "")));
}

function parseTokenPrice(text: string): TokenPrice | undefined {
  const normalized = text.replace(/\s+/g, " ").trim();
  const match = normalized.match(pricePattern);

  if (/Free$/.test(normalized)) {
    return { currency: "USD", amount: new Decimal(0) };
  }

  if (!match?.[1] || !match[2]) {
    return undefined;
  }

  const amount = new Decimal(match[2].replace(/,/g, ""));

  return amount.isFinite() && !amount.isNegative()
    ? { currency: match[1], amount }
    : undefined;
}

function parsePrices(html: string) {
  const $ = cheerio.load(html);
  const prices = new Map<string, { input?: TokenPrice; output?: TokenPrice }>();

  $('[class*="sectionWrapperPricesContentModelsTitle--"]').each(
    (_, element) => {
      const name = $(element).find("p").first().text().trim();
      const block = $(element).next(
        '[class*="sectionWrapperPricesContentModelsPrice--"]',
      );
      const entry: { input?: TokenPrice; output?: TokenPrice } = {};

      block
        .find('[class*="sectionWrapperPricesContentModelsPriceWrapper--"]')
        .each((_, wrapper) => {
          const text = $(wrapper).text();

          if (/Input token/i.test(text)) {
            entry.input = parseTokenPrice(text);
          } else if (/Output token/i.test(text)) {
            entry.output = parseTokenPrice(text);
          }
        });

      if (!entry.input && !entry.output) {
        entry.input = parseTokenPrice(
          $(element)
            .nextUntil('[class*="sectionWrapperPricesContentModelsTitle--"]')
            .text(),
        );
      }

      if (name && !prices.has(name)) {
        prices.set(name, entry);
      }
    },
  );

  return prices;
}

export const infomaniakProvider: ProviderDefinition = {
  name: "infomaniak",
  outputDirectory: "data/providers/infomaniak/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const catalogPage = cheerio.load(
      await fetchText(
        "https://www.infomaniak.com/en/hosting/ai-services/open-source-models",
        { label: "Infomaniak models page error" },
      ),
    );

    const models = parseCatalogModels(catalogPage);
    const cards = parseModelCards(catalogPage);

    progress?.tick(
      `infomaniak.com open-source-models (${models.length})`,
      cards.size > 0,
    );

    if (cards.size === 0) {
      throw new Error("Infomaniak model cards not found");
    }

    const prices = parsePrices(
      await fetchText(
        "https://www.infomaniak.com/en/hosting/ai-services/prices",
        {
          label: "Infomaniak prices page error",
        },
      ),
    );

    progress?.tick(`infomaniak.com prices (${prices.size})`, prices.size > 0);

    if (prices.size === 0) {
      throw new Error("Infomaniak prices not found");
    }

    const rates = new Map<string, Decimal>();

    async function usd(price: TokenPrice | undefined) {
      if (!price) {
        return undefined;
      }

      let rate = rates.get(price.currency);

      if (!rate) {
        rate = await fetchCurrencyExchangeRate(price.currency, "usd");
        rates.set(price.currency, rate);
      }

      return price.amount.mul(rate).toNumber();
    }

    return Promise.all(
      models.map(async (model) => {
        const price =
          prices.get(model.name) ??
          (model.description ? prices.get(model.description) : undefined);
        const card =
          cards.get(model.name) ??
          (model.description ? cards.get(model.description) : undefined);
        const base = modalitiesByType[model.type];
        const input =
          parseInputModalities(card?.get("Modality")) ?? base?.input;

        return compactObject({
          id: model.name,
          name: model.description ?? model.name,
          open_weights: true,
          features: compactObject({
            attachment:
              model.type === "llm" ? hasAttachmentSupport(input) : undefined,
            tool_call: parseFunctionCall(card?.get("Function call")),
          }),
          pricing: tokenBilledTypes.has(model.type)
            ? compactObject({
                input: await usd(price?.input),
                output: await usd(price?.output),
              })
            : undefined,
          limit: compactObject({
            context:
              integerGreaterThanZero(model.maxTokenInput) ??
              parseMaxInputTokens(card?.get("Max. input tokens")),
          }),
          modalities: base ? compactObject({ ...base, input }) : undefined,
        });
      }),
    );
  },
};
