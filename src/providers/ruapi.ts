import Decimal from "decimal.js";
import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const quotaPerMillionTokens = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;
const specLinePattern =
  /^- \[([^\]]+)\]\(https:\/\/www\.ruapi\.ai\/models\/[^)]+\): `([^`]+)` \([^)]*\): (.+)$/gm;

const openrouterKeyByAlias = new Map([
  ["kimi-k3-1-pro-highspeed", "kimi-k3-1-pro"],
  ["nano-banana-pro", "gemini-3-pro-image"],
]);

const outputByEndpoint = new Map<string, ModelModality>([
  ["image-generation", "image"],
  ["openai-video", "video"],
]);

const apiModelSchema = z.object({
  model_name: z.string(),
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
});

const statusSchema = z.object({ data: z.object({ price: z.number() }) });

type Pricing = NonNullable<ModelRecord["pricing"]>;
type Limit = NonNullable<ModelRecord["limit"]>;

type ModelSpec = {
  name: string;
  fields: Map<string, string>;
};

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
  ["ai", "input_audio"],
]);

const ignoredExpressionKeys = new Set(["cc1h", "img", "img_o"]);

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function findOpenrouterModel(
  id: string,
  models: ReadonlyMap<string, ModelRecord>,
): ModelRecord | undefined {
  const key = normalizeKey(id);
  const baseKey = key.replace(/^doubao-/, "").replace(/-20\d{6}$/, "");

  return models.get(key) ?? models.get(baseKey);
}

function parseSpecs(text: string): Map<string, ModelSpec> {
  return new Map(
    [...text.matchAll(specLinePattern)].map(([, name, id, details]) => [
      id!,
      {
        name: name!,
        fields: new Map(
          [
            ...details!.matchAll(
              /(?:^|; )(context|max input|max output|input):? ([^;]+)/g,
            ),
          ].map(([, field, value]) => [field!, value!]),
        ),
      },
    ]),
  );
}

function mergeLimit(
  matched: ModelRecord["limit"],
  spec: ModelSpec | undefined,
): Limit | undefined {
  const isPlaceholderOutput =
    matched?.context !== undefined &&
    matched.output !== undefined &&
    new Decimal(matched.context).mul(0.9).floor().eq(matched.output);
  const pick = (field: string, fallback: number | undefined) => {
    const value = spec?.fields.get(field);
    const parsed = value ? parseScaledNumber(value) : undefined;
    const isRounded = value !== undefined && /\d[KM]\b/.test(value);

    return isRounded ? (fallback ?? parsed) : (parsed ?? fallback);
  };
  const limit = compactObject({
    context: pick("context", matched?.context),
    input: pick("max input", matched?.input),
    output: pick(
      "max output",
      isPlaceholderOutput ? undefined : matched?.output,
    ),
  });

  return Object.keys(limit).length > 0 ? limit : undefined;
}

function fallbackModalities(
  endpoints: readonly string[] | undefined,
  spec: ModelSpec | undefined,
): ModelRecord["modalities"] {
  const modalities = compactObject({
    input: filterModalities(
      spec?.fields.get("input")?.replace("pdf", "file").split(","),
    ),
    output: filterModalities(
      endpoints?.flatMap((endpoint) => outputByEndpoint.get(endpoint) ?? []),
    ),
  });

  return Object.keys(modalities).length > 0 ? modalities : undefined;
}

function groupMultiplier(
  groups: readonly string[] | undefined,
  ratios: Record<string, number>,
): Decimal {
  if (!groups || groups.length === 0 || groups.includes("default")) {
    return new Decimal(ratios.default ?? 1);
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
  model: z.infer<typeof apiModelSchema>,
  usdPerRatio: Decimal,
): Pricing | undefined {
  if (model.quota_type !== 0 || model.model_ratio === unsetModelRatio) {
    return undefined;
  }

  const input = usdPerRatio.mul(model.model_ratio);
  const price = (multiplier: number | undefined) =>
    multiplier === undefined || multiplier <= 0
      ? undefined
      : input.mul(multiplier).toNumber();

  return compactObject({
    input: input.toNumber(),
    output: price(model.completion_ratio),
    cache_read: model.cache_ratio === 1 ? undefined : price(model.cache_ratio),
    cache_write: price(model.create_cache_ratio),
  });
}

export const ruapiProvider: ProviderDefinition = {
  name: "ruapi",
  outputDirectory: "data/providers/ruapi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 4);

    const response = await fetchJson("https://www.ruapi.ai/api/pricing", {
      schema: responseSchema,
      label: "RuAPI pricing API error",
    });

    progress?.tick(`www.ruapi.ai/api/pricing (${response.data.length})`, true);

    const status = await fetchJson("https://www.ruapi.ai/api/status", {
      schema: statusSchema,
      label: "RuAPI status API error",
    });
    const usdPerQuota = new Decimal(status.data.price);

    progress?.tick(
      `top-up rate ($${status.data.price} per quota dollar)`,
      true,
    );

    const specs = parseSpecs(
      await fetchText("https://www.ruapi.ai/llms-full.txt", {
        label: "RuAPI model specs error",
      }).catch(() => ""),
    );

    progress?.tick(`www.ruapi.ai/llms-full.txt (${specs.size})`, true);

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
      const aliasedKey = openrouterKeyByAlias.get(
        normalizeKey(model.model_name),
      );
      const matched = findOpenrouterModel(
        aliasedKey ?? model.model_name,
        openrouterByKey,
      );
      const spec = specs.get(model.model_name);
      const usdPerGroupQuota = usdPerQuota.mul(
        groupMultiplier(model.enable_groups, response.group_ratio),
      );

      return compactObject({
        id: model.model_name,
        name:
          (aliasedKey ? undefined : matched?.name) ??
          spec?.name ??
          model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: model.billing_expr
          ? expressionPricing(model.billing_expr, usdPerGroupQuota)
          : ratioPricing(model, quotaPerMillionTokens.mul(usdPerGroupQuota)),
        limit: mergeLimit(matched?.limit, spec),
        modalities:
          matched?.modalities ??
          fallbackModalities(model.supported_endpoint_types, spec),
      });
    });
  },
};
