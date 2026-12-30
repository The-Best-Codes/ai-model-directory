import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSignificantDigits = 6;

const groupPriceSchema = z.object({
  quota_type: z.number(),
  group_ratio: z.number(),
  input: z.number().optional(),
  output: z.number().optional(),
  cache_read: z.number().optional(),
  cache_write_5m: z.number().optional(),
  billing_expr: z.string().optional(),
});

const apiModelSchema = z.object({
  model_name: z.string(),
  tags: z.string().optional(),
  group_prices: z.record(z.string(), groupPriceSchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type GroupPrice = z.infer<typeof groupPriceSchema>;

type TokenPrices = {
  input: Decimal;
  output: Decimal;
  cacheRead?: Decimal;
  cacheWrite?: Decimal;
};

const offPeakTierPattern = /tier\(\s*"offpeak"\s*,([^)]*)\)/;
const firstTierPattern = /tier\(\s*"[^"]*"\s*,([^)]*)\)/;
const expressionTermPattern = /\b(p|c|cr|cc)\s*\*\s*(\d+(?:\.\d+)?)/g;
const compactDateSuffixPattern = /-\d{8}$/;
const perCallSuffixPattern = /-c$/;

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

function expressionPrices(
  expression: string,
  groupRatio: number,
): TokenPrices | undefined {
  const tier = (expression.match(offPeakTierPattern) ??
    expression.match(firstTierPattern))?.[1];
  const prices = new Map(
    [...(tier ?? "").matchAll(expressionTermPattern)].map((term) => [
      term[1]!,
      new Decimal(term[2]!).mul(groupRatio),
    ]),
  );
  const input = prices.get("p");
  const output = prices.get("c");

  return input && output
    ? {
        input,
        output,
        cacheRead: prices.get("cr"),
        cacheWrite: prices.get("cc"),
      }
    : undefined;
}

function tokenPrices(group: GroupPrice): TokenPrices | undefined {
  if (group.quota_type !== 0) {
    return undefined;
  }

  if (group.billing_expr) {
    return expressionPrices(group.billing_expr, group.group_ratio);
  }

  const { input, output, cache_read, cache_write_5m } = group;

  if (input === undefined || output === undefined || input < 0 || output < 0) {
    return undefined;
  }

  return {
    input: new Decimal(input),
    output: new Decimal(output),
    cacheRead: cache_read === undefined ? undefined : new Decimal(cache_read),
    cacheWrite:
      cache_write_5m === undefined ? undefined : new Decimal(cache_write_5m),
  };
}

function lowestTokenPricing(
  groupPrices: Record<string, GroupPrice>,
): ModelRecord["pricing"] {
  const lowest = Object.values(groupPrices)
    .map(tokenPrices)
    .filter((prices) => prices !== undefined)
    .sort((left, right) =>
      left.input.plus(left.output).cmp(right.input.plus(right.output)),
    )[0];

  if (!lowest) {
    return undefined;
  }

  const round = (price: Decimal | undefined) =>
    price?.toSignificantDigits(priceSignificantDigits).toNumber();
  const input = round(lowest.input)!;
  const cacheRead = round(lowest.cacheRead);
  const hasCacheDiscount = cacheRead !== undefined && cacheRead < input;

  return compactObject({
    input,
    output: round(lowest.output),
    cache_read: hasCacheDiscount ? cacheRead : undefined,
    cache_write: hasCacheDiscount ? round(lowest.cacheWrite) : undefined,
  });
}

function detailsFromTags(
  tags: ReadonlySet<string>,
): Pick<ModelRecord, "features" | "modalities"> {
  if (tags.has("Image")) {
    return { modalities: { output: ["image"] } };
  }

  if (tags.has("Video")) {
    return { modalities: { output: ["video"] } };
  }

  if (!tags.has("Chat")) {
    return {};
  }

  const hasVision = tags.has("Vision");

  return {
    features: compactObject({
      attachment: hasVision || undefined,
      reasoning: tags.has("Reasoning") || undefined,
      tool_call: tags.has("Tools") || undefined,
    }),
    modalities: compactObject({
      input: hasVision ? ["text" as const, "image" as const] : undefined,
      output: ["text" as const],
    }),
  };
}

export const steadyrouterProvider: ProviderDefinition = {
  name: "steadyrouter",
  outputDirectory: "data/providers/steadyrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson(
      "https://www.steadyrouter.com/api/pricing",
      { schema: responseSchema, label: "SteadyRouter pricing API error" },
    );

    progress?.tick(
      `www.steadyrouter.com/api/pricing (${response.data.length})`,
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
      const key = normalizeKey(model.model_name);
      const matched =
        openrouterByKey.get(key) ??
        openrouterByKey.get(
          key
            .replace(compactDateSuffixPattern, "")
            .replace(perCallSuffixPattern, ""),
        );
      const tags = new Set(model.tags?.split(",").map((tag) => tag.trim()));
      const fallback = detailsFromTags(tags);

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features ?? fallback.features,
        pricing: tags.has("Audio")
          ? undefined
          : lowestTokenPricing(model.group_prices),
        limit: matched?.limit,
        modalities: matched?.modalities ?? fallback.modalities,
      });
    });
  },
};
