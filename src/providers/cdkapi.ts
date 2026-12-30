import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { normalizeModelId } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  model_name: z.string().min(1),
  enable_groups: z.array(z.string()),
  billing_expr: z.string().nullish(),
  supported_endpoint_types: z.array(z.string()),
});

const responseSchema = z.object({
  data: z.array(apiModelSchema).min(1),
  group_ratio: z.record(z.string(), z.number().nonnegative()),
});

type Pricing = NonNullable<ModelRecord["pricing"]>;

const expressionKeys = new Map<string, keyof Pricing>([
  ["p", "input"],
  ["c", "output"],
  ["cr", "cache_read"],
  ["cc", "cache_write"],
]);

function tokenPricing(
  model: z.infer<typeof apiModelSchema>,
  ratios: Record<string, number>,
  usdPerCny: Decimal,
): Pricing | undefined {
  const groups = model.enable_groups;
  const group = groups.includes("Claude 标准")
    ? "Claude 标准"
    : groups.includes("GPT 专业")
      ? "GPT 专业"
      : groups.length === 1
        ? groups[0]
        : undefined;
  const ratio =
    group && Object.hasOwn(ratios, group) ? ratios[group] : undefined;

  if (ratio === undefined || !model.billing_expr) {
    return undefined;
  }

  const expression = model.billing_expr.trim();
  const unwrapped =
    expression.startsWith("(") && expression.endsWith(")")
      ? expression.slice(1, -1).trim()
      : expression;
  const tier = unwrapped.match(/^tier\(\s*"[^"]+"\s*,\s*([^()]*)\)$/);
  if (!tier?.[1]) {
    return undefined;
  }

  const pricing: Pricing = {};
  for (const term of tier[1].split("+")) {
    const match = term.trim().match(/^(p|c|cr|cc)\s*\*\s*(\d+(?:\.\d+)?)$/);
    const key = match && expressionKeys.get(match[1]!);
    if (!match || !key || Object.hasOwn(pricing, key)) {
      return undefined;
    }
    pricing[key] = new Decimal(match[2]!).mul(ratio).mul(usdPerCny).toNumber();
  }

  return pricing.input !== undefined && pricing.output !== undefined
    ? pricing
    : undefined;
}

export const cdkapiProvider: ProviderDefinition = {
  name: "cdkapi",
  outputDirectory: "data/providers/cdkapi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);
    const response = await fetchJson("https://www.cdkapi.com/api/pricing", {
      schema: responseSchema,
      label: "CDKAPI pricing API error",
    });

    progress?.tick(
      `www.cdkapi.com/api/pricing (${response.data.length})`,
      true,
    );

    const usdPerCny = await fetchCurrencyExchangeRate("cny", "usd");
    progress?.tick("CNY to USD exchange rate", true);

    const openrouterModels = await openrouterProvider.fetchModels();
    const byId = new Map<string, ModelRecord>();
    for (const model of openrouterModels) {
      const key = normalizeModelId(model.id.split("/").at(-1)!);
      if (!byId.has(key)) {
        byId.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = byId.get(normalizeModelId(model.model_name));
      const isImage =
        model.supported_endpoint_types.includes("image-generation");

      return compactObject({
        id: model.model_name,
        name: matched?.name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: isImage
          ? undefined
          : tokenPricing(model, response.group_ratio, usdPerCny),
        limit: matched?.limit && { context: matched.limit.context },
        modalities:
          matched?.modalities ?? (isImage ? { output: ["image"] } : undefined),
      });
    });
  },
};
