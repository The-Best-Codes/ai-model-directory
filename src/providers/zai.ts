import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { timestampFromUnixSeconds } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  mergeModelLists,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

type ModelSpecs = {
  name?: string;
  input?: ModelModality[];
  output?: ModelModality[];
  context?: number;
  maxOutput?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  structuredOutput?: boolean;
};

const docsBaseUrl = "https://docs.z.ai";

const openWeightsUrl =
  "https://huggingface.co/api/models?author=zai-org&filter=safetensors&limit=1000";

const unlistedGuides = [
  "llm/glm-5.1",
  "llm/glm-5",
  "llm/glm-5-turbo",
  "llm/glm-4.7",
  "llm/glm-4.6",
  "llm/glm-4.5",
  "llm/glm-4-32b-0414-128k",
  "vlm/glm-4.6v",
  "vlm/glm-4.5v",
  "vlm/glm-ocr",
  "image/glm-image",
  "image/cogview-4",
  "video/cogvideox-3",
  "audio/glm-asr-2512",
];

const modelIdsByName = new Map([["cogview-4", "cogView-4-250304"]]);

const sectionModalities: Record<
  string,
  { input: ModelModality[]; output: ModelModality[] }
> = {
  "vision models": { input: ["text", "image"], output: ["text"] },
  "image generation models": { input: ["text"], output: ["image"] },
  "video generation models": { input: ["text", "image"], output: ["video"] },
  "audio models": { input: ["audio"], output: ["text"] },
};

const inputModalityPatterns: [ModelModality, RegExp][] = [
  ["text", /\btext\b/i],
  ["image", /\bimages?\b/i],
  ["audio", /\baudio\b/i],
  ["video", /\bvideos?\b/i],
  ["file", /\b(?:files?|pdf)\b/i],
];

const responseSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), created: z.number().optional() }))
    .min(1),
});

const openWeightsSchema = z.array(z.object({ id: z.string() }));

function unquoteMarkdown(text: string): string {
  return text.replace(/^(?:>[ \t]?)+/gm, "");
}

function parsePricingPage(text: string): ModelRecord[] {
  const models: ModelRecord[] = [];

  for (const section of unquoteMarkdown(text).split(/^\s*#{2,3} /m)) {
    const heading = section.split("\n")[0]?.trim().toLowerCase() ?? "";
    const modalities = sectionModalities[heading] ?? {
      input: ["text"],
      output: ["text"],
    };

    for (const [header, ...body] of markdownTables(section)) {
      if (!header) continue;

      const column = (name: string) =>
        header.findIndex((cell) => cell.toLowerCase() === name);
      const columns = {
        model: column("model"),
        input: column("input"),
        cacheRead: column("cached input"),
        output: column("output"),
      };

      if (columns.model < 0) continue;

      for (const cells of body) {
        const name = cells[columns.model];

        if (!name) continue;

        models.push({
          id: modelIdsByName.get(name.toLowerCase()) ?? name.toLowerCase(),
          name,
          modalities,
          pricing: compactObject({
            input: parseScaledNumber(cells[columns.input] ?? ""),
            output: parseScaledNumber(cells[columns.output] ?? ""),
            cache_read: parseScaledNumber(cells[columns.cacheRead] ?? ""),
          }),
        });
      }
    }
  }

  if (!models.some((model) => model.pricing?.input !== undefined)) {
    throw new Error("Z.ai pricing docs contained no token prices");
  }

  return models;
}

function modelNamesFromTitle(title: string): string[] {
  const [first, ...variants] = title.split("/").map((part) => part.trim());

  if (!first) return [];

  const prefix = first.slice(0, first.lastIndexOf("-") + 1);
  return [first, ...variants.map((variant) => `${prefix}${variant}`)];
}

function cardTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^(input|output) modalit.*$/, "$1 modality");
}

function parseInputModalities(
  value: string | undefined,
): ModelModality[] | undefined {
  const modalities = inputModalityPatterns
    .filter(([, pattern]) => pattern.test(value ?? ""))
    .map(([modality]) => modality);

  return modalities.length > 0 ? modalities : undefined;
}

function parseModelSpecs(text: string): ModelSpecs {
  const cards = new Map(
    [
      ...text.matchAll(/<Card title="([^"]+)"[^>]*>\s*([^<]*?)\s*<\/Card>/g),
      ...text.matchAll(/^\[card\] ([^\n]+)\n\s*\n([^\n]+)$/gm),
    ].map((match) => [cardTitle(match[1] ?? ""), match[2]?.trim() ?? ""]),
  );

  return {
    input: parseInputModalities(cards.get("input modality")),
    output: filterModalities(cards.get("output modality")?.split("/")),
    context: parseScaledNumber(
      cards.get("context length") ??
        text.match(/([\d.]+[KM])-token context window/)?.[1] ??
        "",
    ),
    maxOutput: parseScaledNumber(
      cards.get("maximum output tokens") ??
        text.match(/maximum output length of ([\d.]+[KM]) tokens/)?.[1] ??
        "",
    ),
  };
}

function parseGuide(page: string): Map<string, ModelSpecs> {
  const text = unquoteMarkdown(page);
  const mentions = (pattern: RegExp) => (pattern.test(text) ? true : undefined);
  const features = {
    reasoning: mentions(
      /thinking\.type|capabilities\/thinking-mode|"thinking": \{/,
    ),
    toolCall: mentions(
      /^(?:\[card\]|\*) \[?Function Call|native Function Calling/m,
    ),
    structuredOutput: mentions(/^(?:\[card\]|\*) \[?Structured Output/m),
  };
  const pageSpecs = { ...parseModelSpecs(text), ...features };
  const codes = text.match(/^\* \*\*Model Code\*\*[：:](.*)$/m)?.[1] ?? "";
  const names = [
    ...[...codes.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ""),
    ...[...text.matchAll(/^### (GLM-\S+)$/gm)].map((match) => match[1] ?? ""),
    ...modelNamesFromTitle(text.match(/^# (.+)$/m)?.[1] ?? ""),
  ];

  return new Map([
    ...names.map((name): [string, ModelSpecs] => [
      name.toLowerCase(),
      { ...pageSpecs, name },
    ]),
    ...text
      .split(/^\[tab\] (?=GLM-\S+$)/m)
      .slice(1)
      .map((tab): [string, ModelSpecs] => {
        const name = tab.split("\n")[0]?.trim() ?? "";

        return [
          name.toLowerCase(),
          { ...parseModelSpecs(tab), ...features, name },
        ];
      }),
  ]);
}

async function fetchModelSpecs(): Promise<Map<string, ModelSpecs>> {
  const index = await fetchText(`${docsBaseUrl}/llms.txt`, {
    label: "Z.ai docs index error",
  });
  const urls = new Set([
    ...[
      ...index.matchAll(
        /\((https:\/\/docs\.z\.ai\/guides\/(?:llm|vlm|image|video|audio)\/[^)]+\.md)\)/g,
      ),
    ].map((match) => match[1] ?? ""),
    ...unlistedGuides.map((guide) => `${docsBaseUrl}/guides/${guide}.md`),
  ]);
  const guides = await mapWithConcurrency([...urls], 4, async (url) => {
    try {
      return parseGuide(
        await fetchText(url, { label: "Z.ai model docs error" }),
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes(": 404 ")) {
        return new Map<string, ModelSpecs>();
      }

      throw error;
    }
  });

  return new Map(guides.flatMap((guide) => [...guide]));
}

async function fetchMaxOutputs(): Promise<Map<string, number | undefined>> {
  const tables = markdownTables(
    await fetchText(`${docsBaseUrl}/guides/overview/concept-param.md`, {
      label: "Z.ai parameter docs error",
    }).catch(() => ""),
  );
  const table = tables.find(([header]) => header?.[0] === "Model Code");
  const column = table?.[0]?.indexOf("Maximum max_tokens") ?? -1;

  return new Map(
    column < 0
      ? []
      : table
          ?.slice(1)
          .map((row) => [row[0] ?? "", parseScaledNumber(row[column] ?? "")]),
  );
}

async function fetchOpenWeights(): Promise<Set<string>> {
  try {
    const models = await fetchJson(openWeightsUrl, {
      schema: openWeightsSchema,
      label: "Z.ai Hugging Face models error",
    });

    return new Set(
      models.map((model) => model.id.replace(/^zai-org\//, "").toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

export const zaiProvider: ProviderDefinition = {
  name: "zai",
  outputDirectory: "data/providers/zai/models",
  async fetchModels(progress) {
    const apiKey = process.env.ZAI_API_KEY;

    if (!apiKey) {
      throw new Error("ZAI_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 5);
    const response = await fetchJson("https://api.z.ai/api/paas/v4/models", {
      schema: responseSchema,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "Z.ai models API error",
    });
    progress?.tick(
      `api.z.ai/api/paas/v4/models (${response.data.length})`,
      true,
    );
    const models = parsePricingPage(
      await fetchText(`${docsBaseUrl}/guides/overview/pricing.md`, {
        label: "Z.ai pricing docs error",
      }),
    );
    progress?.tick(
      `docs.z.ai/guides/overview/pricing (${models.length})`,
      true,
    );
    const specs = await fetchModelSpecs();
    progress?.tick(`docs.z.ai model guides (${specs.size})`, true);

    const maxOutputs = await fetchMaxOutputs();
    progress?.tick(
      `docs.z.ai/guides/overview/concept-param (${maxOutputs.size})`,
      true,
    );
    const openWeights = await fetchOpenWeights();
    progress?.tick(`huggingface.co/zai-org (${openWeights.size})`, true);

    const pricedIds = new Set(models.map((model) => model.id));
    const unpriced: ModelRecord[] = response.data
      .filter((model) => !pricedIds.has(model.id))
      .map((model) => ({ id: model.id, name: specs.get(model.id)?.name }));

    const documented = [...models, ...unpriced].map((model) => {
      const spec = specs.get(model.name?.toLowerCase() ?? model.id);
      const input = spec?.input ?? model.modalities?.input;
      const output = spec?.output ?? model.modalities?.output;
      const generatesText = input?.includes("text") && output?.includes("text");

      return compactObject({
        ...model,
        open_weights: openWeights.has(model.id) ? true : undefined,
        limit: compactObject({
          context: spec?.context,
          output: maxOutputs.get(model.id) ?? spec?.maxOutput,
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: spec?.reasoning,
          tool_call: spec?.toolCall,
          structured_output: spec?.structuredOutput,
          temperature: generatesText ? true : undefined,
        }),
      });
    });

    return mergeModelLists(
      response.data.map((model) =>
        compactObject({
          id: model.id,
          release_date: timestampFromUnixSeconds(model.created),
        }),
      ),
      documented,
    );
  },
};
