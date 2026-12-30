import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const priceSchema = z.string().nullish();

const tokenPricingSchema = z.object({
  input_per_1m: priceSchema,
  output_per_1m: priceSchema,
  currency: z.string().nullish(),
});

const cachePricingSchema = z.object({
  cache_read_per_1m: priceSchema,
  cache_write_per_1m: priceSchema,
});

const apiModelSchema = z.object({
  id: z.string(),
  tokenlab: z.object({
    pricing: tokenPricingSchema,
    official_pricing: tokenPricingSchema,
    cache_pricing: cachePricingSchema.nullish(),
    official_cache_pricing: cachePricingSchema.nullish(),
    capabilities: z.array(z.string()),
    max_input_tokens: z.number().nullish(),
    max_output_tokens: z.number().nullish(),
    category: z.string(),
    pricing_unit: z.string(),
    lifecycle: z.object({ released_at: z.string().nullish() }).nullish(),
    public_contract_summary: z
      .object({ public_operations: z.array(z.string()).nullish() })
      .nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const catalogSchema = z.object({
  models: z.array(z.object({ id: z.string(), displayName: z.string().min(1) })),
});

const imageInputOperations = [
  "vision",
  "image-edit",
  "image-to-image",
  "image-to-video",
  "start-end-to-video",
  "reference-to-video",
  "motion-control",
  "image-to-3d",
];

const videoInputOperations = [
  "video-input",
  "video-to-video",
  "motion-control",
];

type ApiModel = z.infer<typeof apiModelSchema>;

function price(value: string | null | undefined) {
  return value === null || value === undefined
    ? undefined
    : nonNegativeNumber(Number(value));
}

function tokenPricing(model: ApiModel) {
  const details = model.tokenlab;

  if (details.pricing_unit !== "per_token") {
    return undefined;
  }

  const platform =
    details.pricing.input_per_1m !== null &&
    details.pricing.input_per_1m !== undefined;
  const pricing = platform ? details.pricing : details.official_pricing;
  const cache = platform
    ? details.cache_pricing
    : details.official_cache_pricing;

  if (pricing.currency && pricing.currency !== "USD") {
    return undefined;
  }

  return compactObject({
    input: price(pricing.input_per_1m),
    output: price(pricing.output_per_1m),
    cache_read: price(cache?.cache_read_per_1m),
    cache_write: price(cache?.cache_write_per_1m),
  });
}

async function fetchDisplayNames() {
  const catalog = await fetchJson(
    "https://tokenlab.sh/model-data/latest.json",
    {
      schema: catalogSchema,
      label: "TokenLab model catalog error",
    },
  );

  return new Map(catalog.models.map((model) => [model.id, model.displayName]));
}

function outputLimit(model: ApiModel) {
  const { max_input_tokens: context, max_output_tokens: output } =
    model.tokenlab;

  return context && output && new Decimal(output).gte(Decimal.mul(context, 0.9))
    ? undefined
    : integerGreaterThanZero(output);
}

function modalitiesFor(model: ApiModel) {
  const operations = [
    ...model.tokenlab.capabilities,
    ...(model.tokenlab.public_contract_summary?.public_operations ?? []),
  ];
  const input: ModelModality[] = [
    "text",
    ...(hasAnyString(operations, ...imageInputOperations)
      ? (["image"] as const)
      : []),
    ...(hasAnyString(operations, ...videoInputOperations)
      ? (["video"] as const)
      : []),
    ...(hasAnyString(operations, "audio-to-video", "realtime")
      ? (["audio"] as const)
      : []),
  ];

  switch (model.tokenlab.category) {
    case "chat":
    case "translation":
      return { input, output: ["text" as const] };
    case "3d":
    case "embedding":
    case "rerank":
      return { input };
    case "image":
      return {
        input,
        output: [
          "image",
          ...(hasAnyString(operations, "text-to-video")
            ? (["video"] as const)
            : []),
        ] as ModelModality[],
      };
    case "video":
      return { input, output: ["video" as const] };
    case "music":
    case "tts":
      return { input, output: ["audio" as const] };
    case "audio":
      return { input, output: ["text" as const, "audio" as const] };
    case "stt":
      return { input: ["audio" as const], output: ["text" as const] };
    default:
      return undefined;
  }
}

export const tokenlabProvider: ProviderDefinition = {
  name: "tokenlab",
  outputDirectory: "data/providers/tokenlab/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.tokenlab.sh/v1/models", {
      schema: responseSchema,
      label: "TokenLab API error",
    });

    progress?.tick(`api.tokenlab.sh/v1/models (${response.data.length})`, true);

    const names = await fetchDisplayNames();

    progress?.tick(`tokenlab.sh/model-data (${names.size})`, names.size > 0);

    return response.data.map((model) => {
      const details = model.tokenlab;
      const capabilities = details.capabilities;
      const modalities = modalitiesFor(model);

      return compactObject({
        id: model.id,
        name: names.get(model.id) ?? model.id,
        release_date: timestampFromDateInput(details.lifecycle?.released_at),
        features:
          details.category === "chat" && capabilities.length > 0
            ? {
                attachment: hasAnyString(capabilities, "vision"),
                reasoning: hasAnyString(capabilities, "reasoning") || undefined,
                tool_call: hasAnyString(capabilities, "tool-use"),
                structured_output: hasAnyString(capabilities, "json-mode"),
              }
            : undefined,
        pricing: tokenPricing(model),
        limit: compactObject({
          context: integerGreaterThanZero(details.max_input_tokens),
          output: outputLimit(model),
        }),
        modalities,
      });
    });
  },
};
