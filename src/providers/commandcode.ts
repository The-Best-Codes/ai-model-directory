import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  context_length: z.number().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const commandcodeProvider: ProviderDefinition = {
  name: "commandcode",
  outputDirectory: "data/providers/commandcode/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.commandcode.ai/provider/v1/models",
      { schema: responseSchema, label: "CommandCode API error" },
    );

    progress?.tick(
      `api.commandcode.ai/provider/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.name ?? model.id,
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
        }),
      }),
    );
  },
};
