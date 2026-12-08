import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { timestampFromUnixSeconds } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const hubModelSchema = z.object({
  Data: z
    .object({
      Name: z.string().nullish(),
      Tasks: z.array(z.object({ Name: z.string() })).nullish(),
    })
    .nullish(),
});

const taskModalities = new Map<
  string,
  { input: ModelModality[]; output: ModelModality[] }
>([
  ["text-generation", { input: ["text"], output: ["text"] }],
  ["text2text-generation", { input: ["text"], output: ["text"] }],
  ["image-text-to-text", { input: ["text", "image"], output: ["text"] }],
  ["image-to-image", { input: ["text", "image"], output: ["image"] }],
  ["text-to-image", { input: ["text"], output: ["image"] }],
]);

async function fetchHubModel(id: string) {
  try {
    const response = await fetchJson(
      `https://modelscope.cn/api/v1/models/${id}`,
      {
        schema: hubModelSchema,
        label: `ModelScope hub API error (${id})`,
      },
    );

    return response.Data ?? undefined;
  } catch {
    return undefined;
  }
}

export const modelscopeProvider: ProviderDefinition = {
  name: "modelscope",
  outputDirectory: "data/providers/modelscope/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api-inference.modelscope.cn/v1/models",
      {
        schema: responseSchema,
        label: "ModelScope API error",
      },
    );

    progress?.tick(
      `api-inference.modelscope.cn/v1/models (${response.data.length})`,
      true,
    );

    progress?.beginPhase("hub", response.data.length);

    return mapWithConcurrency(response.data, 4, async (model) => {
      const hub = await fetchHubModel(model.id);
      progress?.tick(model.id, hub !== undefined);

      const modalities = hub?.Tasks?.map((task) =>
        taskModalities.get(task.Name),
      ).find((value) => value !== undefined);

      return compactObject({
        id: model.id,
        name: hub?.Name ?? model.id,
        release_date:
          model.created > 0
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        open_weights: hub?.Name ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(modalities?.input),
        }),
        modalities: compactObject({
          input: modalities?.input,
          output: modalities?.output,
        }),
      });
    });
  },
};
