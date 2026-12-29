import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const buyerFeeMultiplier = new Decimal("1.05");
const placeholderOutputShare = new Decimal("0.9");

const priceSchema = z.object({
  billable: z.string(),
  unit: z.string(),
  usd: z.number(),
});

const apiModelSchema = z.object({
  id: z.string(),
  match_type: z.string(),
  modality: z.string(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  pricing: z.array(priceSchema).nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const marketModelSchema = z.object({
  model: z.string(),
  kind: z.string().nullish(),
  max_output_tokens: z.number().nullish(),
  reference_price: z
    .object({
      input_usd_per_mtok: z.number().nullish(),
      cache_read_usd_per_mtok: z.number().nullish(),
      output_usd_per_mtok: z.number().nullish(),
    })
    .nullish(),
});

const marketSchema = z.array(marketModelSchema).min(1);

type ApiModel = z.infer<typeof apiModelSchema>;
type MarketModel = z.infer<typeof marketModelSchema>;

function tokenPrice(model: ApiModel, billable: string) {
  const entry = model.pricing?.find(
    (price) => price.billable === billable && price.unit === "mtok",
  );

  return nonNegativeNumber(entry?.usd);
}

function priceBeforeFee(value: number | null | undefined) {
  return value == null
    ? undefined
    : nonNegativeNumber(
        new Decimal(value)
          .div(buyerFeeMultiplier)
          .toDecimalPlaces(8)
          .toNumber(),
      );
}

function pricingFor(model: ApiModel, market: MarketModel | undefined) {
  const reference = market?.reference_price;

  if (reference) {
    return compactObject({
      input: priceBeforeFee(reference.input_usd_per_mtok),
      output: priceBeforeFee(reference.output_usd_per_mtok),
      cache_read: priceBeforeFee(reference.cache_read_usd_per_mtok),
      cache_write: tokenPrice(model, "cache.write.short"),
      output_audio: tokenPrice(model, "output.audio"),
    });
  }

  return compactObject({
    input: tokenPrice(model, "input.text"),
    output: tokenPrice(model, "output.text"),
    cache_read: tokenPrice(model, "cache.read"),
    cache_write: tokenPrice(model, "cache.write.short"),
    output_audio: tokenPrice(model, "output.audio"),
  });
}

function outputLimit(
  context: number | undefined,
  market: MarketModel | undefined,
) {
  const output = integerGreaterThanZero(market?.max_output_tokens);

  return output !== undefined &&
    context !== undefined &&
    placeholderOutputShare.mul(context).lte(output)
    ? undefined
    : output;
}

function inputModalities(model: ApiModel): ModelModality[] {
  const parameters = model.supported_parameters;

  return [
    "text",
    ...(hasAnyString(parameters, "input.image") ? (["image"] as const) : []),
    ...(hasAnyString(parameters, "input.audio") ? (["audio"] as const) : []),
    ...(hasAnyString(parameters, "input.video") ? (["video"] as const) : []),
    ...(hasAnyString(parameters, "input.file") ? (["file"] as const) : []),
  ];
}

function modalitiesFor(model: ApiModel) {
  switch (model.modality) {
    case "text":
      return {
        input: inputModalities(model),
        output: [
          "text" as const,
          ...(hasAnyString(model.supported_parameters, "output.audio")
            ? (["audio"] as const)
            : []),
        ],
      };
    case "embedding":
      return { input: ["text" as const] };
    case "image":
      return { input: inputModalities(model), output: ["image" as const] };
    case "video":
      return { input: inputModalities(model), output: ["video" as const] };
    case "transcription":
      return { input: ["audio" as const], output: ["text" as const] };
    case "sound":
    case "speech":
      return { input: ["text" as const], output: ["audio" as const] };
    case "decision":
      return { input: inputModalities(model) };
    default:
      return undefined;
  }
}

export const liquidProvider: ProviderDefinition = {
  name: "liquid",
  outputDirectory: "data/providers/liquid/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const [response, market] = await Promise.all([
      fetchJson("https://router.inference.ai.exchange/v1/models", {
        schema: responseSchema,
        label: "Architect Inference API error",
      }),
      fetchJson("https://router.inference.ai.exchange/v1/exchange/models", {
        schema: marketSchema,
        label: "Architect Inference market API error",
      }),
    ]);

    const models = response.data.filter(
      (model) => model.match_type === "exact",
    );

    progress?.tick(
      `router.inference.ai.exchange/v1/models (${models.length})`,
      true,
    );
    progress?.tick(
      `router.inference.ai.exchange/v1/exchange/models (${market.length})`,
      true,
    );

    const chatMarkets = new Map(
      market
        .filter((entry) => !entry.kind)
        .map((entry) => [entry.model, entry]),
    );

    return models.map((model) => {
      const modalities = modalitiesFor(model);
      const isText = model.modality === "text";
      const chatMarket = isText ? chatMarkets.get(model.id) : undefined;
      const context =
        model.context_length === 1
          ? undefined
          : integerGreaterThanZero(model.context_length);

      return compactObject({
        id: model.id,
        name: model.id,
        features: isText
          ? compactObject({
              attachment: hasAttachmentSupport(modalities?.input),
              reasoning:
                model.id.endsWith(":thinking") ||
                hasAnyString(
                  model.supported_parameters,
                  "reasoning.budget_tokens",
                ) ||
                undefined,
              tool_call: hasAnyString(model.supported_parameters, "tools"),
              structured_output: hasAnyString(
                model.supported_parameters,
                "response_format.json_schema",
              ),
            })
          : undefined,
        pricing: pricingFor(model, chatMarket),
        limit: compactObject({
          context,
          input:
            context === undefined
              ? undefined
              : integerGreaterThanZero(model.max_input_tokens),
          output: outputLimit(context, chatMarket),
        }),
        modalities,
      });
    });
  },
};
