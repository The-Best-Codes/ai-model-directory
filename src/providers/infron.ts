import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelSchema = z.object({
  id: z.string().min(1),
  display_name: z.string().nullish(),
  category_type: z.string(),
  supported_endpoint_types: z.array(z.string()).nullish(),
  deprecated: z.boolean().optional(),
  is_display_only: z.boolean().optional(),
  supports_function_calling: z.boolean().optional(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  min_prompt_price: z.number().nullish(),
  min_completion_price: z.number().nullish(),
  providers: z
    .array(
      z.object({
        service_tier: z.string(),
        context_length: z.number().nullish(),
        prompt_price: z.number().nullish(),
        completion_price: z.number().nullish(),
      }),
    )
    .optional(),
});

const responseSchema = z.object({
  success: z.literal(true),
  data: z.array(modelSchema),
});

function normalizeModalities(values: readonly string[] | null | undefined) {
  return filterModalities(
    values?.map((value) =>
      value.trim().toLowerCase() === "pdf" ? "file" : value,
    ),
  );
}

function modelLimits(model: z.infer<typeof modelSchema>) {
  const advertised = integerGreaterThanZero(model.context_length);
  const windows = model.providers
    ?.map((route) => integerGreaterThanZero(route.context_length))
    .filter((size) => size !== undefined);
  const largest = windows?.length
    ? Decimal.max(...windows).toNumber()
    : undefined;
  const context =
    advertised && largest
      ? Decimal.min(advertised, largest).toNumber()
      : (advertised ?? largest);
  const bounded = (value: number | null | undefined) => {
    const limit = integerGreaterThanZero(value);
    return limit && context ? Decimal.min(limit, context).toNumber() : limit;
  };

  return compactObject({
    context,
    input: bounded(model.max_input_tokens),
    output: bounded(model.max_output_tokens),
  });
}

function matchingStandardPrices(model: z.infer<typeof modelSchema>) {
  const input = nonNegativeNumber(model.min_prompt_price);
  const output = nonNegativeNumber(model.min_completion_price);
  if (input === undefined || output === undefined) return undefined;

  const available = model.providers?.some(
    (route) =>
      route.service_tier === "standard" &&
      route.prompt_price === input &&
      route.completion_price === output,
  );
  return available ? { input, output } : undefined;
}

export const infronProvider: ProviderDefinition = {
  name: "infron",
  outputDirectory: "data/providers/infron/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const { data } = await fetchJson("https://llm.onerouter.pro/v1/models", {
      schema: responseSchema,
      label: "Infron API error",
    });
    progress?.tick(`llm.onerouter.pro/v1/models (${data.length})`, true);

    const chat = data.filter(
      (model) =>
        model.category_type === "LLM" &&
        !model.deprecated &&
        !model.is_display_only &&
        model.supported_endpoint_types?.includes("openai"),
    );
    if (!chat.length) throw new Error("Infron returned no active chat models");

    return chat.map((model) => {
      const input = normalizeModalities(model.input_modalities);
      const output = normalizeModalities(model.output_modalities);

      return compactObject({
        id: model.id,
        name: model.display_name?.trim() || model.id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          tool_call: model.supports_function_calling || undefined,
        }),
        pricing: matchingStandardPrices(model),
        limit: modelLimits(model),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
