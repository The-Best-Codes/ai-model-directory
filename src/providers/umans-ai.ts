import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  display_name: z.string().nullish(),
  lifecycle: z
    .object({
      production_start_date: z.string().nullish(),
      updates: z.array(z.object({ date: z.string() })).nullish(),
    })
    .nullish(),
  deprecation: z.object({ sunset_date: z.string().nullish() }).nullish(),
  capabilities: z.object({
    max_completion_tokens: z.number().nullish(),
    context_window: z.number().nullish(),
    supports_vision: z.union([z.boolean(), z.string()]).nullish(),
    supports_tools: z.boolean().nullish(),
    reasoning: z.object({ supported: z.boolean().nullish() }).nullish(),
  }),
  weights: z.object({ hf_url: z.string().nullish() }).nullish(),
  pricing: z
    .object({
      input: z.number().nullish(),
      output: z.number().nullish(),
      cache_read: z.number().nullish(),
      cache_write: z.number().nullish(),
    })
    .nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z
  .record(z.string(), apiModelSchema)
  .refine((models) => Object.keys(models).length > 0, {
    message: "must list at least one model",
  });

function isRetired(model: ApiModel): boolean {
  const sunsetDate = model.deprecation?.sunset_date;

  return Boolean(sunsetDate) && new Date(sunsetDate ?? "") <= new Date();
}

function buildInputModalities(model: ApiModel): ModelModality[] | undefined {
  switch (model.capabilities.supports_vision) {
    case true:
      return ["text", "image"];
    case false:
      return ["text"];
    default:
      return undefined;
  }
}

function buildRecord([id, model]: [string, ApiModel]): ModelRecord {
  const { capabilities, lifecycle, pricing } = model;
  const input = buildInputModalities(model);
  const updateDates = lifecycle?.updates?.map(({ date }) => date).sort();

  return compactObject({
    id,
    name: model.display_name || id,
    release_date: timestampFromDateInput(lifecycle?.production_start_date),
    last_updated: timestampFromDateInput(updateDates?.at(-1)),
    open_weights: model.weights?.hf_url ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      reasoning: capabilities.reasoning?.supported ?? undefined,
      tool_call: capabilities.supports_tools ?? undefined,
    }),
    pricing: compactObject({
      input: nonNegativeNumber(pricing?.input),
      output: nonNegativeNumber(pricing?.output),
      cache_read: nonNegativeNumber(pricing?.cache_read),
      cache_write: nonNegativeNumber(pricing?.cache_write || undefined),
    }),
    limit: compactObject({
      context: integerGreaterThanZero(capabilities.context_window),
      output: integerGreaterThanZero(capabilities.max_completion_tokens),
    }),
    modalities: compactObject({ input, output: ["text"] as ModelModality[] }),
  });
}

export const umansAiProvider: ProviderDefinition = {
  name: "umans-ai",
  outputDirectory: "data/providers/umans-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.code.umans.ai/v1/models/info",
      {
        schema: responseSchema,
        label: "Umans AI API error",
      },
    );
    const models = Object.entries(response);

    progress?.tick(`api.code.umans.ai/v1/models/info (${models.length})`, true);

    return models.filter(([, model]) => !isRetired(model)).map(buildRecord);
  },
};
