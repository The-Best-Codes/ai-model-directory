import * as cheerio from "cheerio";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
  plainMarkdown,
} from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport, mergeModelLists } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

type Category = "text" | "decision" | "image" | "video";
type Pricing = NonNullable<ModelRecord["pricing"]>;
type DocsPage = { category: Category; url: string };

const docsBaseUrl = "https://wiki.agnes-ai.com";

const responseSchema = z.object({
  data: z.array(z.object({ id: z.string() })).min(1),
});

const indexHeadings: Record<string, Category> = {
  text: "text",
  "decision models": "decision",
  image: "image",
  video: "video",
};

const tokenPricedHeadings = new Set(["text models", "decision models"]);

const pricingKeys: Record<string, keyof Pricing> = {
  "cached input": "cache_read",
  "input tokens": "input",
  "prefill input": "input",
  "output tokens": "output",
  output: "output",
};

const mediaParameters: [ModelModality, RegExp][] = [
  ["image", /^(images?|first_frame)$/],
  ["audio", /^audios?$/],
  ["video", /^videos?$/],
];

function sectionHeading(section: string) {
  return section.split("\n")[0]?.trim().toLowerCase() ?? "";
}

function parseDocsIndex(text: string): DocsPage[] {
  const pages = text.split(/^#{2,4} /m).flatMap((section) => {
    const category = indexHeadings[sectionHeading(section)];

    return category
      ? [...section.matchAll(/^- \[[^\]]+\]\((https:[^)\s]+\.md)\)/gm)].map(
          (match) => ({ category, url: match[1]! }),
        )
      : [];
  });

  if (!pages.some((page) => page.category === "text")) {
    throw new Error("Agnes docs index lists no text models");
  }

  return pages;
}

function parsePricingPage(text: string) {
  const prices = new Map<string, Pricing>();
  const comingSoon = new Set<string>();

  for (const section of text.split(/^## /m)) {
    const $ = cheerio.load(section);
    const tokenPriced = tokenPricedHeadings.has(sectionHeading(section));

    $("table").each((_, table) => {
      const columns = $(table).find("thead th").length;
      let current: Pricing | undefined;

      $(table)
        .find("tbody tr")
        .each((_, row) => {
          const cells = $(row).children("td");
          const startsModel = cells.length === columns;

          if (startsModel) {
            const label = plainMarkdown(cells.first().text());
            const id = label.split(/\s/)[0] ?? "";
            current = undefined;

            if (/coming soon/i.test(label)) {
              comingSoon.add(id);
            } else if (tokenPriced) {
              current = {};
              prices.set(id, current);
            }
          }

          const item = cells
            .eq(startsModel ? 1 : 0)
            .text()
            .trim()
            .toLowerCase();
          const key = pricingKeys[item];
          const price = parseScaledNumber(cells.last().text());

          if (current && key && price !== undefined) current[key] = price;
        });
    });
  }

  if (![...prices.values()].some((price) => price.input !== undefined)) {
    throw new Error("Agnes pricing docs contain no token prices");
  }

  return { prices, comingSoon };
}

function parseInput(
  category: Category,
  text: string,
  rows: string[][],
): ModelModality[] {
  if (category === "text") {
    return [
      "text",
      ...(/image_url/.test(text) ? (["image"] as const) : []),
      ...(/video_url/.test(text) ? (["video"] as const) : []),
    ];
  }

  return [
    "text",
    ...mediaParameters
      .filter(([, pattern]) =>
        rows.some(
          (row) =>
            pattern.test(row[0] ?? "") &&
            !/not supported/i.test(row.at(-1) ?? ""),
        ),
      )
      .map(([modality]) => modality),
  ];
}

function parseModelDocs(
  { category, url }: DocsPage,
  text: string,
  prices: ReadonlyMap<string, Pricing>,
): ModelRecord {
  const id = text.match(/`(agnes-[a-z0-9.-]+)`/)?.[1];

  if (!id) {
    throw new Error(`Agnes model docs contain no model id: ${url}`);
  }

  const rows = markdownTables(text).flat();
  const valueOf = (pattern: RegExp) =>
    rows.find((row) => pattern.test(row[0] ?? ""))?.[1];
  const chat = category === "text";
  const input = parseInput(category, text, rows);
  const weights = valueOf(/^model weights/i);

  return compactObject({
    id,
    name: text.match(/^# (.+)$/m)?.[1]?.trim(),
    release_date: documentationTimestamp(valueOf(/^release date/i)),
    open_weights: /not open source/i.test(weights ?? "") ? false : undefined,
    limit: chat
      ? compactObject({
          context: parseScaledNumber(
            valueOf(/^context (window|length)/i) ?? "",
          ),
          output: parseScaledNumber(valueOf(/^max(imum)? output/i) ?? ""),
        })
      : undefined,
    modalities: compactObject({
      input,
      output: category === "decision" ? undefined : [category],
    }),
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: (chat && /thinking/i.test(text)) || undefined,
      tool_call: (chat && /`tools`/.test(text)) || undefined,
      temperature: (chat && /`temperature`/.test(text)) || undefined,
    }),
    pricing: prices.get(id),
  });
}

export const agnesProvider: ProviderDefinition = {
  name: "agnes",
  outputDirectory: "data/providers/agnes/models",
  async fetchModels(progress) {
    const apiKey = process.env.AGNES_API_KEY;

    if (!apiKey) {
      throw new Error("AGNES_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 3);
    const response = await fetchJson("https://apihub.agnes-ai.com/v1/models", {
      schema: responseSchema,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "Agnes models API error",
    });
    progress?.tick(
      `apihub.agnes-ai.com/v1/models (${response.data.length})`,
      true,
    );
    const pages = parseDocsIndex(
      await fetchText(`${docsBaseUrl}/llms.txt`, {
        label: "Agnes docs index error",
      }),
    );
    progress?.tick(`wiki.agnes-ai.com/llms.txt (${pages.length})`, true);
    const { prices, comingSoon } = parsePricingPage(
      await fetchText(`${docsBaseUrl}/en/docs/pricing.md`, {
        label: "Agnes pricing docs error",
      }),
    );
    progress?.tick(`wiki.agnes-ai.com/en/docs/pricing (${prices.size})`, true);
    progress?.beginPhase("scraping", pages.length);

    const documented = await mapWithConcurrency(pages, 4, async (page) => {
      const model = parseModelDocs(
        page,
        await fetchText(page.url, { label: "Agnes model docs error" }),
        prices,
      );
      progress?.tick(model.id, true);

      return model;
    });

    return mergeModelLists(
      response.data.map((model) => ({ id: model.id })),
      documented.filter((model) => !comingSoon.has(model.id)),
    );
  },
};
