import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { fetchCurrencyExchangeRate } from "../lib/pricing.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pageSize = 50;
const endpointHost = "bailian-cs.console.aliyun.com";
const endpoint = `https://${endpointHost}/data/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=zeldaHttp.dashscopeModel./zelda/api/v1/modelCenter/listFoundationModels`;
const pricingDocsUrl =
  "https://docs.bailian.console.aliyun.com/en/model-studio/model-pricing.md";

const priceSchema = z.object({
  price: z.string(),
  discount: z.number().nullish(),
  type: z.string(),
  timeBand: z.string().nullish(),
});

const priceGroupSchema = z.object({
  rangeEnd: z.number().optional(),
  prices: z.array(priceSchema),
});

const modelSchema = z.object({
  model: z.string(),
  name: z.string(),
  updateAt: z.string().optional(),
  latestOnlineAt: z.string().optional(),
  features: z.array(z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  supports: z.object({ inference: z.boolean().optional() }).optional(),
  serviceSites: z.array(z.string()).optional(),
  prices: z.array(priceSchema).optional(),
  multiPrices: z.array(priceGroupSchema).optional(),
  inferenceMetadata: z
    .object({
      request_modality: z.array(z.string()).optional(),
      response_modality: z.array(z.string()).optional(),
    })
    .optional(),
  modelInfo: z
    .object({
      contextWindow: z.number().optional(),
      maxInputTokens: z.number().optional(),
      maxOutputTokens: z.number().optional(),
      maxReasoningTokens: z.number().optional(),
      reasoningMaxInputTokens: z.number().optional(),
      reasoningMaxOutputTokens: z.number().optional(),
    })
    .optional(),
  contextWindow: z.number().optional(),
  maxInputTokens: z.number().optional(),
  maxOutputTokens: z.number().optional(),
});

const responseSchema = z.object({
  data: z.object({
    DataV2: z.object({
      data: z.object({
        code: z.string(),
        success: z.boolean(),
        message: z.string().optional(),
        data: z
          .object({
            total: z.number(),
            pageNo: z.number(),
            pageSize: z.number(),
            list: z.array(modelSchema),
          })
          .optional(),
      }),
    }),
  }),
});

function buildBody(pageNo: number) {
  return new URLSearchParams({
    params: JSON.stringify({
      Api: "zeldaHttp.dashscopeModel./zelda/api/v1/modelCenter/listFoundationModels",
      Data: {
        input: {
          pageNo,
          pageSize,
          queryPrice: true,
          group: false,
        },
        cornerstoneParam: {
          xsp_lang: "en-US",
        },
      },
    }),
  });
}

async function fetchPage(pageNo: number) {
  const parsed = await fetchJson(endpoint, {
    schema: responseSchema,
    init: { method: "POST", body: buildBody(pageNo) },
    label: `Alibaba Cloud API error (page ${pageNo})`,
  });
  const data = parsed.data.DataV2.data;

  if (!data.success || data.code !== "200" || !data.data) {
    throw new Error(
      `Alibaba Cloud API error (page ${pageNo}): ${data.message ?? data.code}`,
    );
  }

  return data.data;
}

async function fetchOpenWeightIds() {
  const documentation = await fetchText(pricingDocsUrl, {
    label: "Alibaba Cloud pricing docs error",
  }).catch(() => "");
  const section = documentation
    .split(/^## /m)
    .find((part) => part.startsWith("Text generation - Qwen (open source)"));

  return new Set(section?.split(/[\s<>|`]+/));
}

const priceTypes = {
  input: [
    "input_token",
    "omni_input_token",
    "omni_no_audio_input_token",
    "text_input_token",
    "audio_text_input_token",
    "asr_input_token",
    "tts_input_token",
    "embedding_token",
  ],
  output: [
    "output_token",
    "omni_output_token",
    "omni_no_audio_output_token",
    "omni_text_output_token",
    "purein_text_output_token",
    "audio_text_output_token",
    "translate_multi_text_output_token",
    "asr_output_token",
    "tts_output_token",
  ],
  reasoning: ["thinking_output_token"],
  cache_read: [
    "input_token_cache_read",
    "thinking_input_token_cache_read",
    "input_token_cache",
    "omni_input_token_cache",
  ],
  cache_write: [
    "input_token_cache_creation_5m",
    "thinking_input_token_cache_creation_5m",
  ],
  input_audio: [
    "omni_audio_input_token",
    "audio_input_token",
    "translate_audio_input_token",
  ],
  output_audio: [
    "omni_audio_output_token",
    "audio_output_token",
    "multi_output_token",
    "translate_multi_output_token",
  ],
} as const;

function selectPriceGroup(model: z.infer<typeof modelSchema>) {
  const groups = model.multiPrices;

  if (!groups || groups.length === 0) {
    return undefined;
  }

  return [...groups].sort((left, right) => {
    const leftEnd = left.rangeEnd ?? Number.POSITIVE_INFINITY;
    const rightEnd = right.rangeEnd ?? Number.POSITIVE_INFINITY;
    return leftEnd - rightEnd;
  })[0];
}

function priceInUsd(
  { price, discount }: z.infer<typeof priceSchema>,
  cnyToUsd: Decimal,
) {
  const trimmed = price.trim();

  if (trimmed === "" || !Number.isFinite(Number(trimmed))) {
    return undefined;
  }

  return nonNegativeNumber(
    new Decimal(trimmed)
      .mul(discount ?? 1)
      .mul(cnyToUsd)
      .toNumber(),
  );
}

function priceLookup(model: z.infer<typeof modelSchema>, cnyToUsd: Decimal) {
  const entries = selectPriceGroup(model)?.prices ?? model.prices ?? [];
  const prices = new Map(
    entries
      .filter((entry) => entry.timeBand !== "peak")
      .map((entry) => [entry.type, priceInUsd(entry, cnyToUsd)]),
  );

  return (types: readonly string[]) =>
    types.map((type) => prices.get(type)).find((price) => price !== undefined);
}

function modalityMap(values: string[] | undefined) {
  return filterModalities(values?.map((value) => value.toLowerCase()));
}

export const alibabaCnProvider: ProviderDefinition = {
  name: "alibaba-cn",
  outputDirectory: "data/providers/alibaba-cn/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const cnyToUsd = await fetchCurrencyExchangeRate("cny", "usd");
    const openWeightIds = await fetchOpenWeightIds();
    progress?.tick(pricingDocsUrl, true);

    const firstPage = await fetchPage(1);
    const models = [...firstPage.list];
    const pageCount = Math.max(
      1,
      Math.ceil(firstPage.total / firstPage.pageSize),
    );

    progress?.tick(
      `${endpointHost} page 1/${pageCount} (${firstPage.list.length})`,
      true,
    );

    if (pageCount > 1) {
      progress?.beginPhase("details", pageCount - 1);

      for (let pageNo = 2; pageNo <= pageCount; pageNo += 1) {
        const page = await fetchPage(pageNo);
        models.push(...page.list);
        progress?.tick(
          `${endpointHost} page ${pageNo}/${pageCount} (${page.list.length})`,
          true,
        );
      }
    }

    if (models.length === 0 || models.length < firstPage.total) {
      throw new Error(
        `Alibaba Cloud API returned ${models.length} of ${firstPage.total} models`,
      );
    }

    const callableModels = models.filter(
      (model) => model.supports?.inference !== false,
    );

    return callableModels.map((model) => {
      const price = priceLookup(model, cnyToUsd);
      const features = model.features ?? [];
      const capabilities = model.capabilities ?? [];
      const input = modalityMap(model.inferenceMetadata?.request_modality);
      const output = modalityMap(model.inferenceMetadata?.response_modality);

      return compactObject({
        id: model.model,
        name: model.name,
        open_weights: openWeightIds.has(model.model) || undefined,
        release_date: timestampFromDateInput(
          model.latestOnlineAt ?? model.updateAt,
          { rejectEpoch: true },
        ),
        last_updated: timestampFromDateInput(model.updateAt, {
          rejectEpoch: true,
        }),
        features: compactObject({
          attachment:
            hasAttachmentSource(model.inferenceMetadata?.request_modality) ??
            undefined,
          reasoning:
            hasAnyString(capabilities, "reasoning") ||
            hasAnyString(features, "thinking") ||
            integerGreaterThanZero(model.modelInfo?.reasoningMaxOutputTokens)
              ? true
              : undefined,
          tool_call: hasAnyString(features, "function-calling") || undefined,
          structured_output:
            hasAnyString(features, "structured-outputs") || undefined,
        }),
        pricing: compactObject({
          input: price(priceTypes.input),
          output: price(priceTypes.output),
          reasoning: price(priceTypes.reasoning),
          cache_read: price(priceTypes.cache_read),
          cache_write: price(priceTypes.cache_write),
          input_audio: price(priceTypes.input_audio),
          output_audio: price(priceTypes.output_audio),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(
            model.modelInfo?.contextWindow ?? model.contextWindow,
          ),
          input: integerGreaterThanZero(
            model.modelInfo?.maxInputTokens ?? model.maxInputTokens,
          ),
          output: integerGreaterThanZero(
            model.modelInfo?.maxOutputTokens ?? model.maxOutputTokens,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
