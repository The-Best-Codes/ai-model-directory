import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number().nullish(),
  context_length: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const cheapllmProvider: ProviderDefinition = {
  name: "cheapllm",
  outputDirectory: "data/providers/cheapllm/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://cheapllm.shop/v1/models", {
      schema: responseSchema,
      label: "cheapllm.shop API error",
    });

    progress?.tick(`cheapllm.shop/v1/models (${response.data.length})`, true);

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        release_date: timestampFromUnixSeconds(model.created),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
      }),
    );
  },
};
