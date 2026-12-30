import type Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import {
  convertCurrencyAmount,
  fetchCurrencyExchangeRate,
} from "../lib/pricing.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  model_group: z.string(),
  mode: z.string().nullish(),
  max_tokens: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_cost_per_token: z.number().nullish(),
  output_cost_per_token: z.number().nullish(),
  supports_vision: z.boolean().nullish(),
  supports_video_understanding: z.boolean().nullish(),
  supports_reasoning: z.boolean().nullish(),
  supports_function_calling: z.boolean().nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const modalitiesByMode: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] } | undefined
> = {
  chat: { input: ["text"], output: ["text"] },
  decision: { input: ["text"] },
  embedding: { input: ["text"] },
  rerank: { input: ["text"] },
  ocr: { input: ["text", "image"], output: ["text"] },
  audio_transcription: { input: ["audio"], output: ["text"] },
  image_generation: { input: ["text"], output: ["image"] },
};

function buildModalities(model: ApiModel): ModelRecord["modalities"] {
  const base = modalitiesByMode[model.mode ?? ""];

  if (!base) {
    return undefined;
  }

  const input = new Set(base.input);

  if (model.supports_vision) {
    input.add("image");
  }

  if (model.supports_video_understanding) {
    input.add("video");
  }

  return compactObject({ input: [...input], output: base.output });
}

function buildLimit(model: ApiModel): ModelRecord["limit"] {
  const total = integerGreaterThanZero(model.max_tokens);
  const input = integerGreaterThanZero(model.max_input_tokens);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const context =
    total !== undefined && total >= Math.max(input ?? 0, output ?? 0)
      ? total
      : undefined;

  return compactObject({
    context,
    input,
    output: output === context ? undefined : output,
  });
}

function buildPricing(
  model: ApiModel,
  eurToUsd: Decimal,
): ModelRecord["pricing"] {
  if (!model.input_cost_per_token && !model.output_cost_per_token) {
    return undefined;
  }

  return compactObject({
    input: convertCurrencyAmount(
      pricePerMillion(model.input_cost_per_token),
      eurToUsd,
    ),
    output: convertCurrencyAmount(
      pricePerMillion(model.output_cost_per_token),
      eurToUsd,
    ),
  });
}

function buildRecord(model: ApiModel, eurToUsd: Decimal): ModelRecord {
  const modalities = buildModalities(model);

  return compactObject({
    id: model.model_group,
    name: model.model_group,
    features: compactObject({
      attachment:
        modalities?.input?.some((modality) => modality !== "text") || undefined,
      reasoning: model.supports_reasoning || undefined,
      tool_call: model.supports_function_calling || undefined,
    }),
    pricing: buildPricing(model, eurToUsd),
    limit: buildLimit(model),
    modalities,
  });
}

export const regoloAiProvider: ProviderDefinition = {
  name: "regolo-ai",
  outputDirectory: "data/providers/regolo-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.regolo.ai/model_group/info", {
      schema: responseSchema,
      label: "Regolo AI API error",
    });

    progress?.tick(
      `api.regolo.ai/model_group/info (${response.data.length})`,
      true,
    );

    const eurToUsd = await fetchCurrencyExchangeRate("eur", "usd");

    progress?.tick(`eur->usd (${eurToUsd.toString()})`, true);

    return response.data.map((model) => buildRecord(model, eurToUsd));
  },
};
