import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { documentationTimestamp, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const docsUrl = "https://longcat.chat/platform/docs";
const weightsUrl =
  "https://huggingface.co/api/models?author=meituan-longcat&sort=createdAt&limit=100";
const visionModalities: ModelRecord["modalities"] = {
  input: ["text", "image", "video"],
  output: ["text"],
};

const amountSchema = z.object({
  primary: z.object({ currency: z.string(), amount: z.string() }),
});

const priceSetSchema = z.object({
  inputCacheMissPrice: amountSchema.nullish(),
  inputCacheHitPrice: amountSchema.nullish(),
  outputPrice: amountSchema.nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  paygoEnabled: z.boolean().nullish(),
  paygo: z.object({
    origin: priceSetSchema,
    discount: priceSetSchema.nullish(),
  }),
});

const responseSchema = z.object({
  data: z.object({ models: z.array(apiModelSchema).min(1) }),
});

type ModelLimit = { context: number; output: number };

export function parseModelLimits(html: string): Map<string, ModelLimit> {
  const $ = cheerio.load(html);
  const rows = $("table")
    .first()
    .find("tr")
    .toArray()
    .map((row) =>
      $(row)
        .find("th, td")
        .toArray()
        .map((cell) => $(cell).text().trim()),
    );
  const ids = rows[0]?.slice(1) ?? [];
  const contexts = rows.find(([label]) => label === "Context length");
  const outputs = rows.find(([label]) => label === "max_tokens limit");
  const limits = new Map<string, ModelLimit>();

  ids.forEach((id, index) => {
    const context = parseScaledNumber(contexts?.[index + 1] ?? "");
    const output = parseScaledNumber(outputs?.[index + 1] ?? "");

    if (!id.startsWith("LongCat-") || !context || !output) {
      throw new Error(`LongCat model parameters are invalid for '${id}'`);
    }

    limits.set(id, { context, output });
  });

  if (limits.size === 0) {
    throw new Error("LongCat model parameters table was not found");
  }

  return limits;
}

export function parseVisionModels(html: string): Set<string> {
  const sentence = cheerio
    .load(html)("p")
    .text()
    .match(/The (LongCat-.+?) models? accepts? images and videos/)?.[1];

  if (!sentence) {
    throw new Error("LongCat visual understanding models were not found");
  }

  return new Set(sentence.split(/,\s*(?:and\s+)?|\s+and\s+/));
}

export function parseReleaseDates(html: string): Map<string, string> {
  const $ = cheerio.load(html);
  const dates = new Map<string, string>();

  for (const heading of $("h3").toArray()) {
    const id = $(heading)
      .text()
      .match(/^(LongCat-\S+) (?:Now Available|Release\b)/)?.[1];
    const date = documentationTimestamp(
      $(heading)
        .prevAll("h2")
        .first()
        .text()
        .match(/\d{4}-\d{2}-\d{2}/)?.[0],
    );

    if (id && date) {
      dates.set(id, date);
    }
  }

  if (dates.size === 0) {
    throw new Error("LongCat change log releases were not found");
  }

  return dates;
}

async function fetchOpenWeights(): Promise<Set<string>> {
  const models = await fetchJson(weightsUrl, {
    schema: z.array(z.object({ id: z.string() })).min(1),
    label: "LongCat model weights error",
  });

  return new Set(models.map(({ id }) => id));
}

type Amount = z.infer<typeof amountSchema>;

export const longcatProvider: ProviderDefinition = {
  name: "longcat",
  outputDirectory: "data/providers/longcat/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://longcat.chat/api/pay/commercial/products/overview",
      { schema: responseSchema, label: "LongCat products API error" },
    );

    const [limits, visionModels, releaseDates, openWeights] = await Promise.all(
      [
        fetchText(`${docsUrl}/api/model-params`, {
          label: "LongCat model parameters page error",
        }).then(parseModelLimits),
        fetchText(`${docsUrl}/image-video-understanding`, {
          label: "LongCat visual understanding page error",
        }).then(parseVisionModels),
        fetchText(`${docsUrl}/change-log`, {
          label: "LongCat change log error",
        }).then(parseReleaseDates),
        fetchOpenWeights(),
      ],
    );

    const products = new Map(
      response.data.models.map((model) => [model.id, model]),
    );
    const ids = [...new Set([...products.keys(), ...limits.keys()])];

    progress?.tick(
      `longcat.chat/api/pay/commercial/products/overview (${products.size})`,
      true,
    );

    const rates = new Map<string, Decimal>();

    async function usd(amount: Amount | null | undefined) {
      if (!amount) {
        return undefined;
      }

      const { currency, amount: value } = amount.primary;
      const price = new Decimal(value);

      if (!price.isFinite() || price.isNegative()) {
        return undefined;
      }

      let rate = rates.get(currency);

      if (!rate) {
        rate = await fetchCurrencyExchangeRate(currency, "usd");
        rates.set(currency, rate);
      }

      return price.mul(rate).toNumber();
    }

    return Promise.all(
      ids.map(async (id) => {
        const product = products.get(id);
        const prices =
          product && product.paygoEnabled !== false
            ? (product.paygo.discount ?? product.paygo.origin)
            : undefined;
        const vision = visionModels.has(id);

        return compactObject({
          id,
          name: product?.displayName ?? id,
          release_date: releaseDates.get(id),
          open_weights: openWeights.has(`meituan-longcat/${id}`)
            ? true
            : undefined,
          features: vision ? { attachment: true } : undefined,
          limit: limits.get(id),
          modalities: vision ? visionModalities : undefined,
          pricing: prices
            ? compactObject({
                input: await usd(prices.inputCacheMissPrice),
                output: await usd(prices.outputPrice),
                cache_read: await usd(prices.inputCacheHitPrice),
              })
            : undefined,
        });
      }),
    );
  },
};
