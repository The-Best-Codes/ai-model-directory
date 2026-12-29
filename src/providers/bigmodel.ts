import type Decimal from "decimal.js";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { allModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

type PricingRow = {
  name: string;
  context: string;
  input: string;
  output: string;
  cacheRead: string;
  modalities: ModelModality[];
};

type ModelLimits = {
  context?: number;
  output?: number;
};

type ModelPage = {
  input?: ModelModality[];
  reasoning?: true;
  toolCall?: true;
};

const docsBaseUrl = "https://docs.bigmodel.cn/cn";

const openWeightsUrl =
  "https://huggingface.co/api/models?author=zai-org&limit=1000";

const openWeightsSchema = z.array(z.object({ id: z.string() }));

const modalityLabels: Record<string, ModelModality> = {
  文本: "text",
  图片: "image",
  图像: "image",
  视频: "video",
  文件: "file",
  PDF: "file",
};

const modalitiesByDescription: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] }
> = {
  图像生成: { input: ["text"], output: ["image"] },
  视频生成: { input: ["text", "image"], output: ["video"] },
  文生视频: { input: ["text"], output: ["video"] },
  图生视频: { input: ["text", "image"], output: ["video"] },
  首尾帧: { input: ["text", "image"], output: ["video"] },
  参考生视频: { input: ["text", "image"], output: ["video"] },
  语音生成: { input: ["text"], output: ["audio"] },
  音色克隆: { input: ["text", "audio"], output: ["audio"] },
  语音识别: { input: ["audio"], output: ["text"] },
  语音模型: { input: ["text", "audio"], output: ["audio"] },
  实时音视频: { input: ["text", "audio", "video"] },
  V3: { input: ["text"] },
  V2: { input: ["text"] },
  重排序模型: { input: ["text"] },
};

function unquoteMarkdown(text: string): string {
  return text.replace(/^>[ \t]?/gm, "");
}

function parseModalityLabels(value: string): ModelModality[] {
  const labels = new Set(
    value
      .replace(/（[^）]*）/g, "")
      .split(/[、,，]/)
      .map((label) => modalityLabels[label.trim()])
      .filter((label): label is ModelModality => label !== undefined),
  );

  return allModalities.filter((modality) => labels.has(modality));
}

function parsePricingRows(text: string): PricingRow[] {
  const rows: PricingRow[] = [];

  for (const section of unquoteMarkdown(text).split(/^#{2,3} /m)) {
    const heading = section.split("\n")[0]?.trim() ?? "";
    const sectionModalities: ModelModality[] =
      heading === "视觉理解" ? ["text", "image"] : ["text"];

    for (const [header, ...body] of markdownTables(section)) {
      if (!header) continue;

      const column = (prefix: string) =>
        header.findIndex((cell) => cell.startsWith(prefix));
      const columns = {
        name: column("模型名称"),
        context: column("上下文"),
        input: column("输入单价"),
        output: column("输出单价"),
        cacheRead: column("缓存命中"),
        modalities: column("输入模态"),
      };

      if (columns.name < 0 || columns.input < 0) continue;

      for (const cells of body) {
        const name = cells[columns.name];

        if (!name) continue;

        rows.push({
          name,
          context: cells[columns.context] ?? "",
          input: cells[columns.input] ?? "",
          output: cells[columns.output] ?? "",
          cacheRead: cells[columns.cacheRead] ?? "",
          modalities:
            columns.modalities >= 0
              ? parseModalityLabels(cells[columns.modalities] ?? "")
              : sectionModalities,
        });
      }
    }
  }

  return rows;
}

function parseSpecializedModels(
  text: string,
  exchangeRate: Decimal,
): ModelRecord[] {
  return markdownTables(unquoteMarkdown(text)).flatMap(([header, ...body]) => {
    const name = header?.indexOf("模型名称") ?? -1;
    const description = header?.indexOf("简介") ?? -1;
    const context = header?.indexOf("上下文长度") ?? -1;
    const price = header?.indexOf("单价（元/百万 Tokens）") ?? -1;

    if (name < 0 || description < 0) return [];

    return body.flatMap((cells) => {
      const id = cells[name]?.toLowerCase();
      const modalities = modalitiesByDescription[cells[description] ?? ""];

      if (!id || !modalities) return [];

      return compactObject({
        id,
        name: cells[name],
        limit: compactObject({
          context: parseScaledNumber(cells[context] ?? ""),
        }),
        modalities,
        pricing: compactObject({
          input: convertCurrencyAmount(
            parseScaledNumber(cells[price] ?? ""),
            exchangeRate,
          ),
        }),
      });
    });
  });
}

function parseLimitTables(text: string): Map<string, ModelLimits> {
  const limits = new Map<string, ModelLimits>();

  for (const [header, ...body] of markdownTables(unquoteMarkdown(text))) {
    const name = header?.findIndex((cell) => /^模型(编码)?$/.test(cell)) ?? -1;
    const context = header?.indexOf("上下文") ?? -1;
    const output =
      header?.findIndex((cell) => /^最大(输出| max_tokens)$/.test(cell)) ?? -1;

    if (name < 0 || output < 0) continue;

    for (const cells of body) {
      if (!cells[name]) continue;

      limits.set(
        cells[name],
        compactObject({
          context: parseScaledNumber(cells[context] ?? ""),
          output: parseScaledNumber(cells[output] ?? ""),
        }),
      );
    }
  }

  return limits;
}

function parseModelLinks(text: string): Map<string, string> {
  const links = new Map<string, string>();

  for (const [, name, url] of text.matchAll(
    /\[(?:\*\*)?([^\]*（]+)(?:（[^）]*）)?(?:\*\*)?\]\((https:\/\/docs\.bigmodel\.cn\/cn\/guide\/models\/[^)#]+)[^)]*\)/g,
  )) {
    const id = name?.toLowerCase();

    if (id && url && !links.has(id)) {
      links.set(id, `${url.replace(/\.md$/, "")}.md`);
    }
  }

  return links;
}

function parseReleaseDates(text: string): Map<string, string> {
  const dates = new Map<string, string>();

  for (const section of text.split(/^(?=\*\*\d{4}-\d{2}-\d{2}\*\*)/m)) {
    const released = documentationTimestamp(
      section.match(/^\*\*(\d{4}-\d{2}-\d{2})\*\*/)?.[1],
    );

    if (!released) continue;

    for (const id of parseModelLinks(section).keys()) {
      const known = dates.get(id);

      if (!known || Number(released) < Number(known)) dates.set(id, released);
    }
  }

  return dates;
}

function parseModelPage(page: string): {
  specs: ModelPage;
  variants: string[];
} {
  const text = unquoteMarkdown(unquoteMarkdown(page));
  const [overview = "", capabilities = ""] = text.split(/^## 能力支持$/m);
  const supported = capabilities.split(/^## /m)[0] ?? "";
  const input = parseModalityLabels(
    overview.match(/^\[card\] 输入模态\s+(?:\* )?([^\n]+)$/m)?.[1] ?? "",
  );

  return {
    specs: compactObject({
      input: input.length > 0 ? input : undefined,
      reasoning: /深度思考|思考模式/.test(supported) || undefined,
      toolCall: /\[Function Calling\]/.test(supported) || undefined,
    }),
    variants: [...overview.matchAll(/^\[tab\] (\S+)$/gm)].flatMap(
      ([, name]) => name?.toLowerCase() ?? [],
    ),
  };
}

async function fetchModelPages(
  links: Map<string, string>,
): Promise<Map<string, ModelPage>> {
  const pages = new Map<string, ModelPage>();
  const urls = [...new Set(links.values())];

  await mapWithConcurrency(urls, 4, async (url) => {
    const page = await fetchOptionalText(url);
    const { specs, variants } = parseModelPage(page);
    const linked = [...links].flatMap(([id, link]) => (link === url ? id : []));

    for (const id of new Set([...linked, ...variants])) {
      pages.set(id, { ...specs, ...pages.get(id) });
    }
  });

  return pages;
}

async function fetchOptionalText(url: string): Promise<string> {
  try {
    return await fetchText(url, { label: "BigModel docs error" });
  } catch {
    return "";
  }
}

async function fetchOpenWeights(): Promise<Set<string>> {
  try {
    const models = await fetchJson(openWeightsUrl, {
      schema: openWeightsSchema,
      label: "Z.ai Hugging Face models error",
    });

    return new Set(
      models.map(({ id }) => id.replace("zai-org/", "").toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

function parsePrice(value: string): number | undefined {
  return value === "免费" ? 0 : parseScaledNumber(value);
}

function parseContext(tiers: PricingRow[]): number | undefined {
  const direct = tiers
    .map((tier) => parseScaledNumber(tier.context))
    .find((value) => value !== undefined);

  if (direct !== undefined) return direct;
  if (tiers.some((tier) => /^输入(?:长度)?\s*≥/.test(tier.context))) {
    return undefined;
  }

  const bounds = tiers
    .map(
      (tier) =>
        tier.context.match(/^输入(?:长度)?\s*\[[^,]+,\s*([\d.]+K)\)/)?.[1],
    )
    .flatMap((bound) => (bound ? (parseScaledNumber(bound) ?? []) : []));

  return bounds.length > 0 ? Math.max(...bounds) : undefined;
}

export const bigmodelProvider: ProviderDefinition = {
  name: "bigmodel",
  outputDirectory: "data/providers/bigmodel/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 5);
    const exchangeRatePromise = fetchCurrencyExchangeRate("cny", "usd");
    const pricing = await fetchText(`${docsBaseUrl}/guide/start/pricing.md`, {
      label: "BigModel pricing docs error",
    });
    const rows = parsePricingRows(pricing);

    if (rows.length === 0) {
      throw new Error("BigModel pricing tables were not found");
    }

    progress?.tick(
      `docs.bigmodel.cn/cn/guide/start/pricing (${rows.length})`,
      true,
    );
    const exchangeRate = await exchangeRatePromise;
    progress?.tick(`cny->usd exchange rate (${exchangeRate.toString()})`, true);

    const overview = await fetchText(
      `${docsBaseUrl}/guide/start/model-overview.md`,
      { label: "BigModel model overview error" },
    );
    const overviewLimits = parseLimitTables(overview);

    if (overviewLimits.size === 0) {
      throw new Error("BigModel model overview tables were not found");
    }

    progress?.tick(
      `docs.bigmodel.cn/cn/guide/start/model-overview (${overviewLimits.size})`,
      true,
    );

    const [parameters, releases, openWeights] = await Promise.all([
      fetchOptionalText(`${docsBaseUrl}/guide/start/concept-param.md`),
      fetchOptionalText(`${docsBaseUrl}/update/new-releases.md`),
      fetchOpenWeights(),
    ]);
    const outputLimits = parseLimitTables(parameters);
    const releaseDates = parseReleaseDates(releases);
    progress?.tick(`huggingface.co/zai-org (${openWeights.size})`, true);

    const overviewLinks = parseModelLinks(overview);
    const pages = await fetchModelPages(
      new Map([...parseModelLinks(releases), ...overviewLinks]),
    );
    progress?.tick(`docs.bigmodel.cn model guides (${pages.size})`, true);

    const tiersByName = new Map<string, PricingRow[]>();

    for (const row of rows) {
      tiersByName.set(row.name, [...(tiersByName.get(row.name) ?? []), row]);
    }

    const specialized = parseSpecializedModels(pricing, exchangeRate);
    const pricedNames = new Set([
      ...tiersByName.keys(),
      ...markdownTables(unquoteMarkdown(pricing)).flatMap((table) =>
        table.flatMap(([name]) => name ?? []),
      ),
    ]);

    for (const name of overviewLimits.keys()) {
      if (!pricedNames.has(name)) tiersByName.set(name, []);
    }

    const languageModels = [...tiersByName].map(([name, tiers]) => {
      const id = name.toLowerCase();
      const base =
        tiers.find((tier) => /输出\s*≥/.test(tier.context)) ?? tiers[0];
      const page = pages.get(id);
      const input = page?.input ?? base?.modalities;
      const free = overviewLinks.get(id)?.includes("/models/free/");
      const price = (value: string | undefined) =>
        convertCurrencyAmount(
          value === undefined && free ? 0 : parsePrice(value ?? ""),
          exchangeRate,
        );

      return compactObject({
        id,
        name,
        limit: compactObject({
          context: parseContext(tiers) ?? overviewLimits.get(name)?.context,
          output:
            outputLimits.get(id)?.output ?? overviewLimits.get(name)?.output,
        }),
        modalities: compactObject({ input, output: ["text" as const] }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning:
            page?.reasoning ?? (/thinking|z1/i.test(name) ? true : undefined),
          tool_call: page?.toolCall,
          temperature: true,
        }),
        pricing: compactObject({
          input: price(base?.input),
          output: price(base?.output),
          cache_read: convertCurrencyAmount(
            parsePrice(base?.cacheRead ?? ""),
            exchangeRate,
          ),
        }),
      });
    });

    return [...languageModels, ...specialized].map((model) =>
      compactObject({
        ...model,
        open_weights: openWeights.has(model.id) ? true : undefined,
        release_date: releaseDates.get(model.id),
      }),
    );
  },
};
