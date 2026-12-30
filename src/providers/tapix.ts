import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const siteUrl = "https://tapixai.com";
const pageConcurrency = 6;
const modelIdsMissingFromSitemap = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "gemini-nano-banana-3",
  "glm-5.4",
  "gpt-6.3-astra",
  "kimi-k3.2-flash",
];

const productSchema = z.object({
  "@type": z.literal("Product"),
  name: z.string(),
  offers: z.object({
    priceCurrency: z.literal("USD"),
    lowPrice: z.coerce.number().positive(),
    highPrice: z.coerce.number().positive(),
    availability: z.string(),
  }),
});

function parseSitemapIds(sitemap: string): string[] {
  const ids = [
    ...sitemap.matchAll(
      /<loc>https:\/\/tapixai\.com\/models\/([^<\/]+)<\/loc>/g,
    ),
  ].map((match) => decodeURIComponent(match[1]!));

  if (ids.length === 0) {
    throw new Error("Tapix AI sitemap lists no model pages");
  }

  return ids;
}

function parseModelPage(id: string, page: string): ModelRecord | undefined {
  const title = page.match(/<title>([^<]*)<\/title>/)?.[1];
  const product = page.match(
    /<script type="application\/ld\+json">(\{[^<]*"@type":"Product"[^<]*\})<\/script>/,
  )?.[1];

  if (!title?.includes(" API price: ") || !product) {
    throw new Error(`Tapix AI model page has no price: ${id}`);
  }

  const { name, offers } = productSchema.parse(JSON.parse(product));

  if (name !== id) {
    throw new Error(`Tapix AI model page for ${id} describes ${name}`);
  }

  if (
    !title.includes(" per 1M") ||
    offers.availability !== "https://schema.org/InStock"
  ) {
    return undefined;
  }

  return {
    id,
    name,
    pricing: compactObject({
      input: offers.lowPrice,
      output:
        offers.highPrice === offers.lowPrice ? undefined : offers.highPrice,
    }),
  };
}

export const tapixProvider: ProviderDefinition = {
  name: "tapix",
  outputDirectory: "data/providers/tapix/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const sitemap = await fetchText(`${siteUrl}/sitemap.xml`, {
      label: "Tapix AI sitemap error",
    });
    const ids = [
      ...new Set([...parseSitemapIds(sitemap), ...modelIdsMissingFromSitemap]),
    ];

    progress?.tick(`tapixai.com/sitemap.xml (${ids.length})`, true);
    progress?.beginPhase("fetching", ids.length);

    const models = await mapWithConcurrency(
      ids,
      pageConcurrency,
      async (id) => {
        const page = await fetchText(
          `${siteUrl}/models/${encodeURIComponent(id)}`,
          { label: `Tapix AI model page error (${id})` },
        );
        const model = parseModelPage(id, page);

        progress?.tick(id, true);

        return model;
      },
    );
    const available = models.filter((model) => model !== undefined);

    if (available.length === 0) {
      throw new Error("Tapix AI model pages list no available models");
    }

    return available;
  },
};
