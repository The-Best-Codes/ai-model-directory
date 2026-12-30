import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /^(p|c|cr|cc)\s*\*\s*(\d+(?:\.\d+)?)$/;

const apiModelSchema = z.object({
  model_name: z.string(),
  description: z.string().optional(),
  tags: z.string().optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  input: z.array(z.string()),
  reasoning: z.boolean(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
});

const catalogSchema = z.object({ models: z.array(catalogModelSchema).min(1) });

type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const openrouterKeyAliases = new Map<string, string>([
  ["qwen-image-3-0", "qwen-image-3"],
  ["qwen-image-3-0-pro", "qwen-image-3-pro"],
  ["wan3-0-video", "wan-3-0"],
  ["wan3-0-video-prime", "wan-3-0-prime"],
]);

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function openrouterKeys(model: z.infer<typeof apiModelSchema>): string[] {
  const key = normalizeKey(model.model_name).replace(/^doubao-/, "");
  const servedVersion = model.description
    ?.toLowerCase()
    .split(`${model.model_name.toLowerCase()}-`)[1]
    ?.match(/^(?:20\d{2}-)?(\d{2})-?(\d{2})\b/);

  return [
    ...(servedVersion ? [`${key}-${servedVersion[1]}${servedVersion[2]}`] : []),
    openrouterKeyAliases.get(key) ?? key,
  ];
}

function withoutPlaceholderOutput(
  limit: ModelRecord["limit"],
): ModelRecord["limit"] {
  const isShareOfContext =
    limit?.context !== undefined &&
    new Decimal(limit.context)
      .mul(0.9)
      .floor()
      .eq(limit.output ?? 0);

  return isShareOfContext ? { context: limit.context } : limit;
}

function expressionPricing(
  expression: string | undefined,
): Pricing | undefined {
  const body = expression?.match(firstTierPattern)?.[1];

  if (!body) {
    return undefined;
  }

  const pricing: Pricing = {};

  for (const term of body.split("+")) {
    const match = term.trim().match(expressionTermPattern);
    const key = match ? expressionKeys.get(match[1]!) : undefined;

    if (!match || !key) {
      return undefined;
    }

    pricing[key] = new Decimal(match[2]!).toNumber();
  }

  return pricing;
}

function tagModalities(tags: readonly string[]): {
  input?: ModelModality[];
  output?: ModelModality[];
} {
  if (tags.includes("video")) {
    return { output: ["video"] };
  }

  if (tags.includes("image")) {
    return { output: ["image"] };
  }

  return tags.includes("vision")
    ? { input: ["text", "image"], output: ["text"] }
    : {};
}

export const vancineProvider: ProviderDefinition = {
  name: "vancine",
  outputDirectory: "data/providers/vancine/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://vancine.com/api/pricing", {
      schema: responseSchema,
      label: "Vancine pricing API error",
    });

    progress?.tick(`vancine.com/api/pricing (${response.data.length})`, true);

    const catalog = await fetchJson("https://vancine.com/api/pi/catalog", {
      schema: catalogSchema,
      label: "Vancine catalog API error",
    });
    const catalogById = new Map(
      catalog.models.map((model) => [model.id, model]),
    );

    progress?.tick(
      `vancine.com/api/pi/catalog (${catalog.models.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = openrouterKeys(model)
        .map((key) => openrouterByKey.get(key))
        .find((entry) => entry !== undefined);
      const listed = catalogById.get(model.model_name);
      const tags = (model.tags ?? "")
        .split(",")
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag.length > 0);
      const fallback = tagModalities(tags);
      const input =
        matched?.modalities?.input ??
        filterModalities(listed?.input) ??
        fallback.input;

      return compactObject({
        id: model.model_name,
        name: listed?.name ?? matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: compactObject({
          ...matched?.features,
          attachment:
            matched?.features?.attachment ??
            (input ? input.length > 1 : undefined),
          reasoning:
            matched?.features?.reasoning ??
            listed?.reasoning ??
            (tags.includes("reasoning") || undefined),
        }),
        pricing: expressionPricing(model.billing_expr),
        limit: listed
          ? { context: listed.contextWindow, output: listed.maxTokens }
          : withoutPlaceholderOutput(matched?.limit),
        modalities: compactObject({
          input,
          output:
            matched?.modalities?.output ??
            (listed ? ["text" as const] : fallback.output),
        }),
      });
    });
  },
};
