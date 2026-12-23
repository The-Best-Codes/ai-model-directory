import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const chatEndpoint = "/v1/chat/completions";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
  endpoint: z.string().nullish(),
  pricing: z
    .object({
      input: z.number().nullish(),
      output: z.number().nullish(),
    })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  capabilities: z
    .object({
      tool_calls: z.boolean().nullish(),
    })
    .nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const sidehopProvider: ProviderDefinition = {
  name: "sidehop",
  outputDirectory: "data/providers/sidehop/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.sidehop.com/v1/models", {
      schema: responseSchema,
      label: "Sidehop API error",
    });

    const models = response.data.filter(
      (model) => (model.endpoint ?? chatEndpoint) === chatEndpoint,
    );

    progress?.tick(`api.sidehop.com/v1/models (${models.length})`, true);

    return models.map((model) => {
      const parameters = model.supported_parameters;

      return compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          tool_call:
            model.capabilities?.tool_calls ??
            hasAnyString(parameters, "tools", "tool_choice"),
          structured_output: hasAnyString(parameters, "response_format"),
          temperature: hasAnyString(parameters, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(model.pricing?.input),
          output: nonNegativeNumber(model.pricing?.output),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
      });
    });
  },
};
