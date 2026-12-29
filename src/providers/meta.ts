import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import {
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const docsBaseUrl = "https://dev.meta.ai/docs";
const researchBaseUrl = "https://research.meta.ai";

const responseSchema = z.object({
  data: z.array(z.object({ id: z.string(), created: z.number() })).min(1),
});

const pricingKeys: Record<string, keyof NonNullable<ModelRecord["pricing"]>> = {
  "cached input": "cache_read",
  input: "input",
  output: "output",
};

function sections(text: string, level: string): string[] {
  return text.split(new RegExp(`^${level} `, "m")).slice(1);
}

function codeSpans(text: string): string[] {
  return [...text.matchAll(/`([a-z0-9.-]+)`/g)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  );
}

function parseModalityList(value: string | undefined): ModelModality[] {
  return (
    filterModalities(
      (value?.toLowerCase().match(/text|image|video|audio|pdf/g) ?? []).map(
        (entry) => (entry === "pdf" ? "file" : entry),
      ),
    ) ?? []
  );
}

function tableBlocks(section: string) {
  const blocks: { ids: string[]; table: string[][] }[] = [];
  let ids = codeSpans(section.split("\n")[0] ?? "");

  for (const block of section.split(/\n\s*\n/)) {
    if (block.trim().startsWith("|")) {
      const [table] = markdownTables(block);
      if (table) blocks.push({ ids, table });
      continue;
    }

    const blockIds = codeSpans(block);
    if (blockIds.length > 0) ids = blockIds;
  }

  return blocks;
}

function parsePricing(pricingPage: string) {
  const pricing = new Map<string, NonNullable<ModelRecord["pricing"]>>();

  for (const section of sections(pricingPage, "###")) {
    for (const { ids, table } of tableBlocks(section)) {
      const [header, ...rows] = table;
      const standardColumn = header?.findIndex((cell) =>
        /^(standard mode|up to)/i.test(cell),
      );
      const contributorColumn = header?.findIndex((cell) =>
        /^contributor mode/i.test(cell),
      );

      if (!header || standardColumn === undefined || standardColumn < 0) {
        continue;
      }

      for (const id of ids) {
        const column = id.endsWith("-contributor")
          ? contributorColumn
          : standardColumn;
        const modelPricing: NonNullable<ModelRecord["pricing"]> = {};

        for (const row of rows) {
          const key = pricingKeys[row[0]?.toLowerCase() ?? ""];
          const value =
            column !== undefined && column >= 0
              ? parseScaledNumber(row[column] ?? "")
              : undefined;

          if (key && value !== undefined) modelPricing[key] = value;
        }

        if (Object.keys(modelPricing).length > 0) pricing.set(id, modelPricing);
      }
    }
  }

  return pricing;
}

function listedIds(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function columnValue(
  header: readonly string[],
  row: readonly string[],
  pattern: RegExp,
): string | undefined {
  const index = header.findIndex((cell) => pattern.test(cell));
  return index >= 0 ? row[index] : undefined;
}

type FamilySpecs = {
  context?: number;
  output?: number;
  reasoning?: boolean;
  tool_call?: boolean;
  structured_output?: boolean;
  temperature?: boolean;
};

function parseFamilyPage(page: string, chatAcceptsTemperature: boolean) {
  const specs = new Map<string, FamilySpecs>();
  const rows = markdownTables(page).flat();
  const value = (pattern: RegExp) =>
    rows.find((cells) => pattern.test(cells[0] ?? ""))?.[1];
  const ids = rows
    .filter((cells) => /model ids?$|variants$/i.test(cells[0] ?? ""))
    .flatMap((cells) => listedIds(cells[1]));
  const context = value(/^context window$/i);
  const output = value(/^max output$/i);
  const supportsChat = /chat completions/i.test(value(/^endpoints$/i) ?? "");

  for (const id of ids) {
    specs.set(id, {
      context: context ? parseScaledNumber(context) : undefined,
      output: output ? parseScaledNumber(output) : undefined,
      reasoning: value(/^reasoning effort$/i) ? true : undefined,
      tool_call: /\[tool calling\]/i.test(page) ? true : undefined,
      structured_output: /\[structured output\]/i.test(page) ? true : undefined,
      temperature: supportsChat && chatAcceptsTemperature ? true : undefined,
    });
  }

  return specs;
}

function familyPageSlugs(modelsPage: string): string[] {
  return [
    ...new Set(
      [
        ...modelsPage.matchAll(
          /See the \[[^\]]+\]\(https:\/\/dev\.meta\.ai\/docs\/([a-z0-9-]+)\) page/g,
        ),
      ].flatMap((match) => (match[1] ? [match[1]] : [])),
    ),
  ];
}

function parseOverviewModalities(modelsPage: string) {
  const [header, ...rows] =
    markdownTables(modelsPage).find((table) =>
      table[0]?.some((cell) => /^use case$/i.test(cell)),
    ) ?? [];

  return new Map(
    rows.flatMap((row) =>
      listedIds(columnValue(header ?? [], row, /^model$/i)).map(
        (family) =>
          [
            family,
            {
              input: parseModalityList(
                columnValue(header ?? [], row, /^input$/i),
              ),
              output: parseModalityList(
                columnValue(header ?? [], row, /^output$/i),
              ),
            },
          ] as const,
      ),
    ),
  );
}

async function fetchReleaseDate(
  id: string,
  sitemap: string,
): Promise<string | undefined> {
  const slug = id.replace(/-1\.0$/, "").replaceAll(".", "-");
  const url = sitemap.match(
    new RegExp(
      `${researchBaseUrl}/blog/(?:introducing-(?:[a-z0-9-]+-and-)?)?${slug}(?=<)`,
    ),
  )?.[0];

  if (!url) return undefined;

  const page = await fetchText(url, {
    label: "Meta announcement error",
  }).catch(() => "");

  return timestampFromDateInput(
    page.match(/article:published_time" content="([^"]+)"/)?.[1],
    { rejectEpoch: true },
  );
}

function parseModelDetails(
  modelsPage: string,
  familyPages: readonly string[],
  chatAcceptsTemperature: boolean,
  ids: readonly string[],
) {
  const details = new Map<string, Omit<ModelRecord, "id">>();
  const familySpecs = new Map(
    familyPages.flatMap((page) => [
      ...parseFamilyPage(page, chatAcceptsTemperature),
    ]),
  );
  const overviewModalities = parseOverviewModalities(modelsPage);

  for (const section of sections(modelsPage, "##")) {
    const heading = section.split("\n")[0]?.trim();
    const [header, ...rows] =
      markdownTables(section).find((table) =>
        table[0]?.some((cell) => /^model id$/i.test(cell)),
      ) ?? [];

    if (!header) continue;

    for (const id of ids) {
      const baseId = id.replace(/-contributor$/, "");
      const row = rows.find((cells) => listedIds(cells[0]).includes(baseId));

      if (!row) continue;

      const specs = familySpecs.get(id) ?? familySpecs.get(baseId);
      const overview = overviewModalities.get(heading ?? "");
      const input =
        filterModalities([
          ...parseModalityList(columnValue(header, row, /^input$/i)),
          ...(overview?.input ?? []),
        ]) ?? [];
      const output =
        filterModalities([
          ...parseModalityList(columnValue(header, row, /^output$/i)),
          ...(overview?.output ?? []),
        ]) ?? [];
      const context = columnValue(header, row, /^context window$/i);
      const version = baseId.match(/\d+(\.\d+)*/)?.[0];
      const name = heading && version ? `${heading} ${version}` : heading;

      details.set(
        id,
        compactObject({
          name:
            name && id.endsWith("-contributor") ? `${name} Contributor` : name,
          limit: compactObject({
            context:
              specs?.context ??
              (context ? parseScaledNumber(context) : undefined),
            output: specs?.output,
          }),
          modalities: compactObject({
            input: input.length > 0 ? input : undefined,
            output: output.length > 0 ? output : undefined,
          }),
          features: compactObject({
            attachment:
              input.length > 0 ? hasAttachmentSupport(input) : undefined,
            reasoning: specs?.reasoning,
            tool_call: specs?.tool_call,
            structured_output: specs?.structured_output,
            temperature: specs?.temperature,
          }),
        }),
      );
    }
  }

  return details;
}

export const metaProvider: ProviderDefinition = {
  name: "meta",
  outputDirectory: "data/providers/meta/models",
  async fetchModels(progress) {
    const apiKey = process.env.MUSE_API_KEY;

    if (!apiKey) {
      throw new Error("MUSE_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 3);
    const response = await fetchJson("https://api.meta.ai/v1/models", {
      schema: responseSchema,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "Meta models API error",
    });
    const ids = response.data.map((model) => model.id);
    progress?.tick(`api.meta.ai/v1/models (${ids.length})`, true);
    const pricingPage = await fetchText(
      `${docsBaseUrl}/pricing-rate-limits.md`,
      { label: "Meta pricing docs error" },
    );
    progress?.tick("dev.meta.ai/docs/pricing-rate-limits", true);
    const modelsPage = await fetchText(`${docsBaseUrl}/models.md`, {
      label: "Meta models docs error",
    });
    progress?.tick("dev.meta.ai/docs/models", true);
    const slugs = familyPageSlugs(modelsPage);
    progress?.beginPhase("details", slugs.length);
    const familyPages = await Promise.all(
      slugs.map(async (slug) => {
        const page = await fetchText(`${docsBaseUrl}/${slug}.md`, {
          label: "Meta model family docs error",
        });
        progress?.tick(`dev.meta.ai/docs/${slug}`, true);
        return page;
      }),
    );
    const [chatPage, sitemap] = await Promise.all([
      fetchText(`${docsBaseUrl}/protocols/chat-completions.md`, {
        label: "Meta chat completions docs error",
      }).catch(() => ""),
      fetchText(`${researchBaseUrl}/sitemap.xml`, {
        label: "Meta research sitemap error",
      }).catch(() => ""),
    ]);
    const chatAcceptsTemperature = markdownTables(chatPage)
      .flat()
      .some((cells) => cells[0] === "temperature");
    const pricing = parsePricing(pricingPage);
    const details = parseModelDetails(
      modelsPage,
      familyPages,
      chatAcceptsTemperature,
      ids,
    );

    if (pricing.size === 0 || details.size === 0) {
      throw new Error("Meta docs tables could not be parsed");
    }

    const releaseDates = await Promise.all(
      response.data.map((model) =>
        model.created > 0
          ? timestampFromUnixSeconds(model.created)
          : fetchReleaseDate(model.id, sitemap),
      ),
    );

    return response.data.map((model, index) =>
      compactObject({
        id: model.id,
        release_date: releaseDates[index],
        ...details.get(model.id),
        pricing: pricing.get(model.id),
      }),
    );
  },
};
