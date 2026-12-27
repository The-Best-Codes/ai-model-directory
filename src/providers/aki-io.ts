import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchText } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const websiteUrl = "https://aki.io";
const maxConcurrentRequests = 4;

const catalogRowSchema = z.object({
  url: z.string().regex(/^\/models\/[a-z0-9/-]+$/),
  "table-category": z.enum(["chat-llm", "image-gen", "embedding", "ocr"]),
  "endpoint-count": z.string(),
  created: z.string(),
  context: z.coerce.number(),
  features: z.string(),
  "price-image-input": z.coerce.number(),
});

const productSchema = z.object({
  name: z.string().min(1),
  offers: z
    .array(
      z.object({
        name: z.string(),
        description: z.string(),
        price: z.coerce.number().nonnegative(),
        priceCurrency: z.literal("EUR"),
      }),
    )
    .min(1),
});

type CatalogRow = z.infer<typeof catalogRowSchema>;
type Product = z.infer<typeof productSchema>;

function parseCatalog(html: string): CatalogRow[] {
  const rows = [...html.matchAll(/data-model-row\s([\s\S]*?)@click=/g)]
    .map(([, attributes = ""]) =>
      catalogRowSchema.parse(
        Object.fromEntries(
          [...attributes.matchAll(/data-([a-z0-9-]+)="([^"]*)"/g)].map(
            ([, name, value]) => [name, value],
          ),
        ),
      ),
    )
    .filter((row) => row["endpoint-count"] === "1");

  if (rows.length === 0) {
    throw new Error("AKI.IO models page: no models found");
  }

  return [...new Map(rows.map((row) => [row.url, row])).values()];
}

function parseOutputLimits(html: string): Map<string, number> {
  const limits = new Map<string, number>();

  for (const [, id, output] of html.matchAll(
    />([a-z0-9.-]+-tl\d)<\/td>\s*<td[^>]*>\d+<\/td>\s*<td[^>]*>(\d+)<\/td>/g,
  )) {
    const value = Number(output);
    limits.set(id!, value);
    limits.set(`${Math.round(value / 1000)}K`, value);
  }

  if (limits.size === 0) {
    throw new Error("AKI.IO available models docs: no output limits found");
  }

  return limits;
}

function parseModelPage(html: string, url: string) {
  const id = html.match(/>Model ID<\/span>\s*<code[^>]*>([^<]+)<\/code>/)?.[1];
  const product = html.match(
    /<script type="application\/ld\+json">(.*?"SoftwareApplication".*?)<\/script>/,
  )?.[1];

  if (!id || !product) {
    throw new Error(`AKI.IO model page: missing model details (${url})`);
  }

  return {
    id: id.trim(),
    product: productSchema.parse(JSON.parse(product)),
    outputLabel: html.match(
      /<dt[^>]*>Max output<\/dt>\s*<dd[^>]*>([^<]*)<\/dd>/,
    )?.[1],
    openWeights: />Hugging Face<\/a>/.test(html) ? true : undefined,
  };
}

function tokenPrice(product: Product, name: string): number | undefined {
  return product.offers.find(
    (offer) =>
      offer.name === name && offer.description.endsWith("per 1M tokens"),
  )?.price;
}

function buildModalities(
  row: CatalogRow,
  vision: boolean,
): ModelRecord["modalities"] {
  const textAndImage: ModelModality[] = ["text", "image"];

  switch (row["table-category"]) {
    case "image-gen":
      return { input: textAndImage, output: ["image"] };
    case "ocr":
      return { input: ["image", "file"], output: ["text"] };
    case "embedding":
      return { input: row["price-image-input"] > 0 ? textAndImage : ["text"] };
    case "chat-llm":
      return { input: vision ? textAndImage : ["text"], output: ["text"] };
  }
}

export const akiIoProvider: ProviderDefinition = {
  name: "aki-io",
  outputDirectory: "data/providers/aki-io/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const rows = parseCatalog(
      await fetchText(`${websiteUrl}/models/`, {
        label: "AKI.IO models page error",
      }),
    );

    progress?.tick(`aki.io/models (${rows.length})`, true);

    const outputLimits = parseOutputLimits(
      await fetchText(`${websiteUrl}/docs/getting-started/available-models/`, {
        label: "AKI.IO available models docs error",
      }),
    );

    progress?.tick("aki.io/docs/getting-started/available-models", true);

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");

    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);
    progress?.beginPhase("fetching model pages", rows.length);

    return mapWithConcurrency(rows, maxConcurrentRequests, async (row) => {
      const { id, product, outputLabel, openWeights } = parseModelPage(
        await fetchText(`${websiteUrl}${row.url}`, {
          label: `AKI.IO model page error (${row.url})`,
        }),
        row.url,
      );

      progress?.tick(id, true);

      const category = row["table-category"];
      const features = row.features.split("|");
      const vision = hasAnyString(features, "vision");
      const price = (name: string) =>
        convertCurrencyAmount(tokenPrice(product, name), eurToUsd);

      return compactObject({
        id,
        name: product.name,
        release_date:
          category === "chat-llm" || category === "ocr"
            ? timestampFromDateInput(row.created, { rejectEpoch: true })
            : undefined,
        open_weights: openWeights,
        features:
          category === "chat-llm"
            ? {
                attachment: vision,
                reasoning: hasAnyString(features, "reasoning"),
                tool_call: hasAnyString(features, "tools"),
                structured_output: hasAnyString(features, "json"),
              }
            : undefined,
        pricing: compactObject({
          input: price("Input price"),
          output: price("Output price"),
          cache_read: price("Cache read price"),
        }),
        limit: compactObject({
          context:
            category === "image-gen"
              ? undefined
              : integerGreaterThanZero(row.context),
          output:
            outputLimits.get(id) ??
            (outputLabel ? outputLimits.get(outputLabel.trim()) : undefined),
        }),
        modalities: buildModalities(row, vision),
      });
    });
  },
};
