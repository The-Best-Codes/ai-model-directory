import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        created: z.number().optional(),
        operations: z.array(z.object({ type: z.string() })).nullish(),
      }),
    )
    .min(1),
});

const ratesSchema = z.object({
  input_million_tokens_price: z.number(),
  output_million_tokens_price: z.number(),
  cache_read_million_tokens_price: z.number().nullish(),
  cache_write_million_tokens_price: z.number().nullish(),
});

const periodRatesSchema = z.object({
  average: ratesSchema,
  off_peak: z.object({ average: ratesSchema }).nullish(),
});

const timeOfUseSchema = z
  .object({
    enabled: z.boolean(),
    off_peak_periods: z
      .array(z.object({ start: z.string(), end: z.string() }))
      .nullish(),
  })
  .nullish();

const billingPolicySchema = z.union([
  periodRatesSchema.extend({
    type: z.literal("prompt_cache_tokens"),
    explicit_cache_pricing_enabled: z.boolean().nullish(),
    time_of_use: timeOfUseSchema,
  }),
  z.object({
    type: z.literal("tiered_prompt_cache_tokens"),
    tiers: z.array(periodRatesSchema).min(1),
    time_of_use: timeOfUseSchema,
  }),
  z
    .object({ type: z.string().optional() })
    .refine(({ type }) => !type?.endsWith("prompt_cache_tokens"))
    .transform(() => undefined),
]);

const operationSchema = z.object({
  id: z.number(),
  type: z.string(),
  price: z.number(),
  input_million_tokens_price_average: z.number(),
  output_million_tokens_price_average: z.number(),
  billing_policy: billingPolicySchema.nullish(),
  params: z
    .array(z.object({ name: z.string(), control: z.string().nullish() }))
    .nullish(),
});

const discountSchema = z
  .object({ platform_discount_factor: z.number().positive().max(1).nullish() })
  .nullish();

const serviceSchema = z.object({
  ident: z.string(),
  name: z.string(),
  tags: z.array(z.object({ slug: z.string() })).nullish(),
  capabilities: z
    .object({
      agent_visible: z.boolean().nullish(),
      context_window: z.number().nullish(),
      max_output_tokens: z.number().nullish(),
      input_modalities: z.array(z.string()).nullish(),
      supported_reasoning_levels: z.array(z.string()).nullish(),
    })
    .nullish(),
  model_info: z.object({ mirror_url: z.string().nullish() }).nullish(),
  operation_summary: z
    .object({
      operations: z
        .array(
          z.object({
            operation_id: z.number(),
            input_price: discountSchema,
            output_price: discountSchema,
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const operationsResponseSchema = z
  .array(
    z.object({ service: serviceSchema, operations: z.array(operationSchema) }),
  )
  .min(1);

type Service = z.infer<typeof serviceSchema>;
type Operation = z.infer<typeof operationSchema>;
type TimeOfUse = z.infer<typeof timeOfUseSchema>;

const modalitiesByType: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] } | undefined
> = {
  text2text: { input: ["text"], output: ["text"] },
  systemone: { input: ["text"] },
  embeddings: { input: ["text"] },
  rerank: { input: ["text"] },
  moderation: { input: ["text"] },
  privacy_extract: { input: ["text"] },
  text2image: { input: ["text"], output: ["image"] },
  image2image: { input: ["image"], output: ["image"] },
  image_matting: { input: ["image"], output: ["image"] },
  image2text: { input: ["image"], output: ["text"] },
  image23d: { input: ["image"] },
  doc2md: { input: ["image", "file"], output: ["text"] },
  text2video: { input: ["text"], output: ["video"] },
  image_video2video: { input: ["image", "video"], output: ["video"] },
  audio_video2video: { input: ["audio", "video"], output: ["video"] },
  text2speech: { input: ["text"], output: ["audio"] },
  text2music: { input: ["text"], output: ["audio"] },
  speech2text: { input: ["audio"], output: ["text"] },
};

const tokenBilledTypes = new Set([
  "text2text",
  "systemone",
  "embeddings",
  "rerank",
]);
const inputOnlyTypes = new Set(["embeddings", "rerank"]);
const speechTypes = new Set(["text2speech", "text2music", "speech2text"]);
const parameterControlsWithoutContent = new Set([
  "boolean",
  "number",
  "select",
  "slider",
]);
const imageTags = [
  "multi-modal",
  "vision-language",
  "vision-language-label",
  "text_recognition_label",
];

const placeholderPriceThreshold = new Decimal("0.0001");
const minutesPerDay = 24 * 60;

function realPrice(value: number): number | undefined {
  return value < 0 || (value > 0 && placeholderPriceThreshold.gt(value))
    ? undefined
    : value;
}

function minuteOfDay(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);

  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function isMostlyOffPeak(timeOfUse: TimeOfUse): boolean {
  if (!timeOfUse?.enabled) {
    return false;
  }

  const offPeakMinutes = (timeOfUse.off_peak_periods ?? []).reduce(
    (total, { start, end }) => {
      const duration = minuteOfDay(end) - minuteOfDay(start);

      return total + (duration > 0 ? duration : duration + minutesPerDay);
    },
    0,
  );

  return offPeakMinutes * 2 > minutesPerDay;
}

function operationRates(operation: Operation): z.infer<typeof ratesSchema> {
  const policy = operation.billing_policy;

  if (!policy) {
    return {
      input_million_tokens_price: operation.input_million_tokens_price_average,
      output_million_tokens_price:
        operation.output_million_tokens_price_average,
    };
  }

  const rates =
    policy.type === "tiered_prompt_cache_tokens" ? policy.tiers[0]! : policy;
  const ignoresTimeOfUse =
    policy.type === "prompt_cache_tokens" &&
    policy.explicit_cache_pricing_enabled;

  return !ignoresTimeOfUse && isMostlyOffPeak(policy.time_of_use)
    ? (rates.off_peak?.average ?? rates.average)
    : rates.average;
}

function buildPricing(
  service: Service,
  operations: readonly Operation[],
  cnyToUsd: Decimal,
): ModelRecord["pricing"] {
  const operation = operations.find(({ type }) => tokenBilledTypes.has(type));

  if (!operation) {
    return undefined;
  }

  const rates = operationRates(operation);
  const input = rates.input_million_tokens_price;
  const output = rates.output_million_tokens_price;

  if (operation.price > 0 && input === 0 && output === 0) {
    return undefined;
  }

  const discounts = service.operation_summary?.operations?.find(
    ({ operation_id }) => operation_id === operation.id,
  );
  const inputFactor = discounts?.input_price?.platform_discount_factor ?? 1;
  const outputFactor = discounts?.output_price?.platform_discount_factor ?? 1;
  const usd = (value: number | null | undefined, factor: number) =>
    value === null || value === undefined
      ? undefined
      : convertCurrencyAmount(realPrice(value), cnyToUsd.mul(factor));
  const cacheRead = rates.cache_read_million_tokens_price;
  const cacheWrite = rates.cache_write_million_tokens_price;

  return compactObject({
    input: usd(input, inputFactor),
    output: inputOnlyTypes.has(operation.type)
      ? undefined
      : usd(output, outputFactor),
    cache_read:
      cacheRead && cacheRead < input ? usd(cacheRead, inputFactor) : undefined,
    cache_write:
      cacheWrite &&
      cacheWrite > input &&
      cacheWrite !== operation.input_million_tokens_price_average
        ? usd(cacheWrite, inputFactor)
        : undefined,
  });
}

function tokenCountFromTags(
  tags: ReadonlySet<string>,
  pattern: RegExp,
): number | undefined {
  const counts = [...tags].flatMap((tag) => {
    const match = tag.match(pattern);

    return match
      ? [new Decimal(match[1]!).mul(match[2] === "m" ? 1_000_000 : 1000)]
      : [];
  });

  return counts.length > 0
    ? integerGreaterThanZero(Decimal.max(...counts).toNumber())
    : undefined;
}

function buildLimit(
  service: Service | undefined,
  tags: ReadonlySet<string>,
): ModelRecord["limit"] {
  const context =
    integerGreaterThanZero(service?.capabilities?.context_window) ??
    tokenCountFromTags(tags, /^context_size_(\d+(?:\.\d+)?)([km])$/);
  const output =
    integerGreaterThanZero(service?.capabilities?.max_output_tokens) ??
    tokenCountFromTags(
      tags,
      /^(?:context_size_output|max_tokens)_(\d+(?:\.\d+)?)([km])$/,
    );

  return compactObject({
    context,
    output: output === context ? undefined : output,
  });
}

function parameterModality(name: string): ModelModality | undefined {
  if (/prompt$/.test(name)) return "text";
  if (/image|frame/.test(name)) return "image";
  if (/video/.test(name)) return "video";
  if (/audio/.test(name)) return "audio";
  return undefined;
}

function buildModalities(
  types: readonly string[],
  service: Service | undefined,
  operations: readonly Operation[],
  tags: ReadonlySet<string>,
): ModelRecord["modalities"] {
  const known = types.flatMap((type) => modalitiesByType[type] ?? []);

  if (known.length === 0) {
    return undefined;
  }

  const input = new Set<string>(known.flatMap((entry) => entry.input));
  const output = new Set<string>(known.flatMap((entry) => entry.output ?? []));

  for (const { type, params } of operations) {
    if (!modalitiesByType[type] || speechTypes.has(type)) {
      continue;
    }

    for (const { name, control } of params ?? []) {
      const modality = parameterModality(name);

      if (modality && !parameterControlsWithoutContent.has(control ?? "")) {
        input.add(modality);
      }

      if (name === "modalities") {
        output.add("audio");
      }
    }
  }

  if (types.some((type) => tokenBilledTypes.has(type))) {
    for (const modality of service?.capabilities?.input_modalities ?? []) {
      input.add(modality);
    }

    if (imageTags.some((tag) => tags.has(tag))) {
      input.add("image");
    }

    if (tags.has("multimodal_audio_processing")) {
      input.add("audio");
    }
  }

  if (
    operations.some(
      ({ type, params }) =>
        type === "embeddings" &&
        params?.some(
          ({ name, control }) => name === "input" && control === "multimodal",
        ),
    )
  ) {
    input.add("image");
  }

  return compactObject({
    input: filterModalities([...input]),
    output: filterModalities([...output]),
  });
}

function displayName(id: string, service: Service | undefined): string {
  const name = service?.name.trim().replaceAll("\u2011", "-");

  return name && !/\p{Script=Han}/u.test(name) ? name : id;
}

function hasPublishedWeights(service: Service | undefined): true | undefined {
  const repository = service?.model_info?.mirror_url?.split("/").at(-1);

  return (
    (repository !== undefined &&
      repository.toLowerCase() === service?.ident.toLowerCase()) ||
    undefined
  );
}

export const moarkProvider: ProviderDefinition = {
  name: "moark",
  outputDirectory: "data/providers/moark/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const { data: models } = await fetchJson(
      "https://api.moark.com/v1/models?include_details=true",
      { schema: modelsResponseSchema, label: "Moark models API error" },
    );

    progress?.tick(`api.moark.com/v1/models (${models.length})`, true);

    const services = await fetchJson(
      "https://moark.com/api/pay/service/operations",
      {
        schema: operationsResponseSchema,
        label: "Moark service operations API error",
      },
    );

    progress?.tick(
      `moark.com/api/pay/service/operations (${services.length})`,
      true,
    );

    const cnyToUsd = await fetchCurrencyExchangeRate("cny", "usd");

    progress?.tick(`cny->usd exchange rate (${cnyToUsd.toString()})`, true);

    const servicesById = new Map(
      services.map((entry) => [entry.service.ident.toLowerCase(), entry]),
    );

    return models.map((model) => {
      const entry = servicesById.get(model.id.toLowerCase());
      const service = entry?.service;
      const operations = entry?.operations ?? [];
      const tags = new Set(
        service?.tags?.map(({ slug }) => slug.trim().toLowerCase()),
      );
      const types = [
        ...new Set((model.operations ?? []).map(({ type }) => type)),
      ];
      const modalities = buildModalities(types, service, operations, tags);
      const chatParameters = new Set(
        operations
          .filter(({ type }) => type === "text2text")
          .flatMap(({ params }) => params?.map(({ name }) => name) ?? []),
      );

      return compactObject({
        id: model.id,
        name: displayName(model.id, service),
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: hasPublishedWeights(service),
        features: compactObject({
          attachment: hasAttachmentSupport(modalities?.input),
          reasoning:
            tags.has("deep_reflection_label") ||
            chatParameters.has("enable_thinking") ||
            Boolean(
              service?.capabilities?.supported_reasoning_levels?.length,
            ) ||
            undefined,
          tool_call:
            tags.has("function_calling") ||
            service?.capabilities?.agent_visible ||
            undefined,
          temperature: chatParameters.has("temperature") || undefined,
        }),
        pricing: service
          ? buildPricing(service, operations, cnyToUsd)
          : undefined,
        limit: buildLimit(service, tags),
        modalities,
      });
    });
  },
};
