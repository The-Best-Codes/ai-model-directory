import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const quotaPerMillionTokens = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;

const contextPattern = /\b(\d+)([KM]) context\b/;
const reasoningPattern = /context, reasoning\b|reasoning \(thinking\) on\b/;
const toolCallPattern = /\btool call(?:ing|s)\b/;
const textOnlyPattern = /\bText only\b/;

const apiModelSchema = z.object({
  model_name: z.string(),
  description: z.string().optional(),
  tags: z.string().optional(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  enable_groups: z.array(z.string()).optional(),
  supported_endpoint_types: z.array(z.string()).optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number()),
  auto_groups: z.array(z.string()).min(1),
});

const statusSchema = z.object({ data: z.object({ price: z.number() }) });

type ApiModel = z.infer<typeof apiModelSchema>;
type Modalities = NonNullable<ModelRecord["modalities"]>;
type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const modalitiesByTag = new Map<string, Modalities>([
  ["image", { output: ["image"] }],
  ["video", { output: ["video"] }],
  ["tts", { input: ["text"], output: ["audio"] }],
  ["stt", { input: ["audio"], output: ["text"] }],
]);

const ignoredExpressionKeys = new Set(["cc1h", "img_o"]);

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function publisherKey(id: string): string {
  return normalizeKey(id.replaceAll("/", "-"));
}

function groupMultiplier(
  groups: readonly string[] = [],
  ratios: Record<string, number>,
  autoGroups: readonly string[],
): Decimal {
  const autoGroup = autoGroups.find((group) => groups.includes(group));
  const autoRatio = autoGroup === undefined ? undefined : ratios[autoGroup];

  if (autoRatio !== undefined) {
    return new Decimal(autoRatio);
  }

  const known = groups
    .map((group) => ratios[group])
    .filter((ratio): ratio is number => ratio !== undefined && ratio >= 0);

  return known.length > 0 ? Decimal.min(...known) : new Decimal(1);
}

function expressionPricing(
  expression: string,
  usdPerQuota: Decimal,
): Pricing | undefined {
  const body = expression.match(firstTierPattern)?.[1];

  if (!body) {
    return undefined;
  }

  const pricing: Pricing = {};

  for (const term of body.split("+")) {
    const match = term.trim().match(expressionTermPattern);

    if (!match) {
      return undefined;
    }

    const key = expressionKeys.get(match[1]!);

    if (key) {
      pricing[key] = new Decimal(match[2]!).mul(usdPerQuota).toNumber();
    } else if (!ignoredExpressionKeys.has(match[1]!)) {
      return undefined;
    }
  }

  return pricing.input === undefined ? undefined : pricing;
}

function ratioPricing(
  model: ApiModel,
  usdPerRatio: Decimal,
): Pricing | undefined {
  const endpoints = model.supported_endpoint_types ?? [];

  if (
    model.quota_type !== 0 ||
    model.model_ratio === unsetModelRatio ||
    endpoints.includes("openai-audio")
  ) {
    return undefined;
  }

  const input = usdPerRatio.mul(model.model_ratio);
  const price = (multiplier: number | undefined) =>
    multiplier === undefined || multiplier <= 0
      ? undefined
      : input.mul(multiplier).toNumber();

  return compactObject({
    input: input.toNumber(),
    output: endpoints.includes("embeddings")
      ? undefined
      : price(model.completion_ratio),
    cache_read: model.cache_ratio === 1 ? undefined : price(model.cache_ratio),
    cache_write: price(model.create_cache_ratio),
  });
}

function describedContext(description: string): number | undefined {
  const match = description.match(contextPattern);

  return match
    ? new Decimal(match[1]!).mul(match[2] === "M" ? 1_000_000 : 1000).toNumber()
    : undefined;
}

function modelModalities(
  model: ApiModel,
  matched: ModelRecord | undefined,
): Modalities | undefined {
  const tag = model.tags?.toLowerCase() ?? "";

  if (tag === "vision") {
    return {
      input: filterModalities([
        "text",
        "image",
        ...(matched?.modalities?.input ?? []),
      ]),
      output: matched?.modalities?.output ?? ["text"],
    };
  }

  if (tag === "text-only" || textOnlyPattern.test(model.description ?? "")) {
    return { input: ["text"], output: ["text"] };
  }

  return matched?.modalities ?? modalitiesByTag.get(tag);
}

export const ezkielynaProvider: ProviderDefinition = {
  name: "ezkielyna",
  outputDirectory: "data/providers/ezkielyna/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(
      "https://api.ezkielyna.store/api/pricing",
      {
        schema: responseSchema,
        label: "Ezkielyna pricing API error",
      },
    );

    progress?.tick(
      `api.ezkielyna.store/api/pricing (${response.data.length})`,
      true,
    );

    const status = await fetchJson("https://api.ezkielyna.store/api/status", {
      schema: statusSchema,
      label: "Ezkielyna status API error",
    });
    const toUsd = await fetchCurrencyExchangeRate("idr", "usd");
    const usdPerQuota = new Decimal(status.data.price).mul(toUsd);

    progress?.tick(
      `top-up rate (Rp${status.data.price} per quota dollar)`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      if (model.id.startsWith("openrouter/")) {
        continue;
      }

      for (const key of [normalizeKey(model.id), publisherKey(model.id)]) {
        if (!openrouterByKey.has(key)) {
          openrouterByKey.set(key, model);
        }
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.model_name));
      const usdPerGroupQuota = usdPerQuota.mul(
        groupMultiplier(
          model.enable_groups,
          response.group_ratio,
          response.auto_groups,
        ),
      );
      const description = model.description ?? "";
      const modalities = modelModalities(model, matched);

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: compactObject({
          ...matched?.features,
          attachment:
            modalities === matched?.modalities
              ? matched?.features?.attachment
              : hasAttachmentSupport(modalities?.input),
          reasoning:
            matched?.features?.reasoning ??
            (reasoningPattern.test(description) || undefined),
          tool_call:
            matched?.features?.tool_call ??
            (toolCallPattern.test(description) || undefined),
        }),
        pricing: model.billing_expr
          ? expressionPricing(model.billing_expr, usdPerGroupQuota)
          : ratioPricing(model, quotaPerMillionTokens.mul(usdPerGroupQuota)),
        limit: matched?.limit ?? {
          context: describedContext(description),
        },
        modalities,
      });
    });
  },
};
