import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const echoProvider: ProviderDefinition = {
  name: "echo",
  outputDirectory: "data/providers/echo/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://echo.tracerml.ai/v1/models", {
      schema: responseSchema,
      label: "Echo API error",
    });

    progress?.tick(
      `echo.tracerml.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.display_name ?? model.id,
      }),
    );
  },
};
