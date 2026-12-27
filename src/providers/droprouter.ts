import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://droprouter.com/v1/models";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  created: z.number().nullish(),
  type: z.string().nullish(),
  status: z.string().nullish(),
  context_length: z.number().nullish(),
  pricing: z
    .object({
      input_per_million: z.number().nullish(),
      output_per_million: z.number().nullish(),
      cached_input_per_million: z.number().nullish(),
    })
    .nullish(),
  capabilities: z
    .object({
      tools: z.boolean().nullish(),
      max_output_tokens: z.number().nullish(),
      parameters: z.array(z.string()).nullish(),
      input_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const droprouterProvider: ProviderDefinition = {
  name: "droprouter",
  outputDirectory: "data/providers/droprouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "DropRouter API error",
    });

    const models = response.data.filter(
      (model) => model.type === "chat" && model.status === "live",
    );

    progress?.tick(`droprouter.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const parameters = model.capabilities?.parameters;
      const inputModalities = filterModalities(
        model.capabilities?.input_modalities,
      );

      return compactObject({
        id: model.id,
        name: model.name ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSupport(inputModalities),
          tool_call: model.capabilities?.tools ?? undefined,
          reasoning: hasAnyString(parameters, "reasoning_effort") || undefined,
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.input_per_million),
          output: nonNegativeNumber(model.pricing?.output_per_million),
          cache_read: nonNegativeNumber(
            model.pricing?.cached_input_per_million,
          ),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.capabilities?.max_output_tokens),
        }),
        modalities: inputModalities
          ? { input: inputModalities, output: ["text" as const] }
          : undefined,
      });
    });
  },
};
