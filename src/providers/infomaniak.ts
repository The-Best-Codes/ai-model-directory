import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const modelObjectPattern =
  /\{"name":"[^{}]*?"type":"[a-z]+","isBeta":(?:true|false)\}/g;

const pricePattern = /([A-Z]{3})\s*([\d.,]+)\s*\/\s*1M tokens/;

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output: ModelModality[] } | undefined
> = {
  llm: { input: ["text"], output: ["text"] },
  image: { input: ["text"], output: ["image"] },
  stt: { input: ["audio"], output: ["text"] },
};

const catalogModelSchema = z.object({
  name: z.string(),
  description: z.string().nullish(),
  maxTokenInput: z.number().nullish(),
  type: z.string(),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;

type TokenPrice = { currency: string; amount: Decimal };

function parseCatalogModels(html: string) {
  const models = new Map<string, CatalogModel>();

  for (const [match] of html.matchAll(modelObjectPattern)) {
    try {
      const parsed = catalogModelSchema.safeParse(JSON.parse(match));

      if (parsed.success && !models.has(parsed.data.name)) {
        models.set(parsed.data.name, parsed.data);
      }
    } catch {
      continue;
    }
  }

  return [...models.values()];
}

function parseTokenPrice(text: string): TokenPrice | undefined {
  const match = text.replace(/\s+/g, " ").match(pricePattern);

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
            .addBack()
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

    const models = parseCatalogModels(
      await fetchText(
        "https://www.infomaniak.com/en/hosting/ai-services/open-source-models",
        { label: "Infomaniak models page error" },
      ),
    );

    progress?.tick(
      `infomaniak.com open-source-models (${models.length})`,
      models.length > 0,
    );

    if (models.length === 0) {
      throw new Error("Infomaniak model catalog not found");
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
        const tokenBilled = model.type === "llm" || model.type === "embedding";

        return compactObject({
          id: model.name,
          name: model.description ?? model.name,
          pricing: tokenBilled
            ? compactObject({
                input: await usd(price?.input),
                output: await usd(price?.output),
              })
            : undefined,
          limit: compactObject({
            context: integerGreaterThanZero(model.maxTokenInput),
          }),
          modalities: modalitiesByType[model.type],
        });
      }),
    );
  },
};
