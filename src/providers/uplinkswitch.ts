import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  supported_parameters: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const uplinkswitchProvider: ProviderDefinition = {
  name: "uplinkswitch",
  outputDirectory: "data/providers/uplinkswitch/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://api.uplinkswitch.com/v1/models", {
      schema: responseSchema,
      label: "UplinkSwitch API error",
    });

    progress?.tick(
      `api.uplinkswitch.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const parameters = model.supported_parameters;

      return compactObject({
        id: model.id,
        name: model.id,
        features: compactObject({
          reasoning: hasAnyString(parameters, "reasoning") || undefined,
          tool_call:
            hasAnyString(parameters, "tools", "tool_choice") || undefined,
          structured_output:
            hasAnyString(parameters, "structured_outputs", "response_format") ||
            undefined,
        }),
      });
    });
  },
};
