import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const quotaPerMillionTokens = new Decimal(2);
const unsetModelRatio = 37.5;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /^([a-z][a-z0-9_]*)\s*\*\s*(\d+(?:\.\d+)?)$/;

const modelNamePattern = /^- `([^`]+)` — (.+)$/gm;

const apiModelSchema = z.object({
  model_name: z.string(),
  quota_type: z.number(),
  model_ratio: z.number(),
  completion_ratio: z.number(),
  cache_ratio: z.number().optional(),
  create_cache_ratio: z.number().optional(),
  enable_groups: z.array(z.string()).optional(),
  billing_expr: z.string().optional(),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number()),
});

const statusSchema = z.object({ data: z.object({ price: z.number() }) });

const capabilitySchema = z.object({
  id: z.string(),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  tool_calling: z.boolean().nullish(),
  reasoning: z
    .object({ supported_efforts: z.array(z.string()).nullish() })
    .nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
});

const capabilitiesSchema = z.object({
  models: z.array(capabilitySchema).min(1),
});

type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

const ignoredExpressionKeys = new Set(["cc1h", "img_o"]);

function capabilityDetails(
  capability: z.infer<typeof capabilitySchema> | undefined,
): Pick<ModelRecord, "features" | "limit" | "modalities"> {
  const input = filterModalities(capability?.input_modalities);

  return {
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: capability?.reasoning?.supported_efforts?.length
        ? true
        : undefined,
      tool_call: capability?.tool_calling ?? undefined,
    }),
    limit: compactObject({
      context: integerGreaterThanZero(capability?.context_window),
      output: integerGreaterThanZero(capability?.max_output_tokens),
    }),
    modalities: compactObject({
      input,
      output: filterModalities(capability?.output_modalities),
    }),
  };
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

export const uncensuredaiProvider: ProviderDefinition = {
  name: "uncensuredai",
  outputDirectory: "data/providers/uncensuredai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 4);

    const response = await fetchJson("https://uncensuredai.com/api/pricing", {
      schema: responseSchema,
      label: "UncensuredAI pricing API error",
    });

    progress?.tick(
      `uncensuredai.com/api/pricing (${response.data.length})`,
      true,
    );

    const status = await fetchJson("https://uncensuredai.com/api/status", {
      schema: statusSchema,
      label: "UncensuredAI status API error",
    });
    const usdPerQuota = new Decimal(status.data.price);

    progress?.tick(
      `top-up rate ($${status.data.price} per quota dollar)`,
      true,
    );

    const capabilities = await fetchJson(
      "https://uncensuredai.com/model-capabilities.json",
      {
        schema: capabilitiesSchema,
        label: "UncensuredAI model capabilities error",
      },
    );
    const capabilityById = new Map(
      capabilities.models.map((model) => [model.id, model]),
    );

    progress?.tick(
      `uncensuredai.com/model-capabilities.json (${capabilities.models.length})`,
      true,
    );

    const apiDocs = await fetchText("https://uncensuredai.com/en/api.md", {
      label: "UncensuredAI API docs error",
    }).catch(() => "");
    const nameById = new Map(
      [...apiDocs.matchAll(modelNamePattern)].map(([, id, name]) => [
        id!,
        name!.trim(),
      ]),
    );

    progress?.tick(`uncensuredai.com/en/api.md (${nameById.size})`, true);

    return response.data.map((model) => {
      const usdPerGroupQuota = usdPerQuota.mul(
        groupMultiplier(model.enable_groups, response.group_ratio),
      );

      return compactObject({
        id: model.model_name,
        name: nameById.get(model.model_name) ?? model.model_name,
        ...capabilityDetails(capabilityById.get(model.model_name)),
        pricing: model.billing_expr
          ? expressionPricing(model.billing_expr, usdPerGroupQuota)
          : ratioPricing(model, quotaPerMillionTokens.mul(usdPerGroupQuota)),
      });
    });
  },
};
