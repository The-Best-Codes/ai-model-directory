import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

export const alibabaCodingPlanProvider: ProviderDefinition = {
  name: "alibaba-coding-plan",
  outputDirectory: "data/providers/alibaba-coding-plan/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://coding-intl.dashscope.aliyuncs.com/v1/models",
      {
        schema: responseSchema,
        label: "Alibaba Coding Plan API error",
      },
    );

    progress?.tick(
      `coding-intl.dashscope.aliyuncs.com/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
      }),
    );
  },
};
