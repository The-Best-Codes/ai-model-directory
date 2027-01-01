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
      const input = filterModalities(model.input_modalities);
      const output = filterModalities(model.output_modalities);

      return compactObject({
        id: model.id,
        name: model.display_name?.trim() || model.id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          tool_call: model.supports_function_calling,
        }),
        pricing: matchingStandardPrices(model),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          input: integerGreaterThanZero(model.max_input_tokens),
          output: integerGreaterThanZero(model.max_output_tokens),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
