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
      CreatedTime: z.number().nullish(),
      Tasks: z.array(z.object({ Name: z.string() })).nullish(),
    })
    .nullish(),
});

const modelProvidersSchema = z.object({
  Data: z.object({ Providers: z.array(z.object({ Name: z.string() })) }),
});

const autoRoutingSuffix = ":auto";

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

async function isHostedByModelScope(id: string) {
  try {
    const response = await fetchJson(
      `https://modelscope.cn/api/v1/inference/list_model_providers?ModelId=${encodeURIComponent(id)}`,
      {
        schema: modelProvidersSchema,
        label: `ModelScope inference providers API error (${id})`,
      },
    );

    return response.Data.Providers.some(({ Name }) => Name === "ModelScope");
  } catch {
    return false;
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

    if (response.data.length === 0) {
      throw new Error("ModelScope API returned no models");
    }

    const repositoryIds = [
      ...new Set(
        response.data.map((model) => model.id.replace(autoRoutingSuffix, "")),
      ),
    ];

    progress?.beginPhase("hub", repositoryIds.length);

    const repositories = new Map(
      await mapWithConcurrency(repositoryIds, 4, async (id) => {
        const [hub, hosted] = await Promise.all([
          fetchHubModel(id),
          isHostedByModelScope(id),
        ]);
        progress?.tick(id, hub !== undefined);

        return [id, { hub, hosted }] as const;
      }),
    );

    if (![...repositories.values()].some(({ hub }) => hub)) {
      throw new Error("ModelScope hub API returned no model details");
    }

    return response.data.map((model) => {
      const isAutoRouted = model.id.endsWith(autoRoutingSuffix);
      const repository = repositories.get(
        model.id.replace(autoRoutingSuffix, ""),
      );
      const hub = repository?.hub;
      const modalities = hub?.Tasks?.map((task) =>
        taskModalities.get(task.Name),
      ).find((value) => value !== undefined);
      const releasedAt = hub?.CreatedTime || model.created;
      const isFree =
        !isAutoRouted &&
        repository?.hosted &&
        modalities?.output.includes("text");

      return compactObject({
        id: model.id,
        name: hub?.Name
          ? `${hub.Name}${isAutoRouted ? autoRoutingSuffix : ""}`
          : model.id,
        release_date:
          releasedAt > 0 ? timestampFromUnixSeconds(releasedAt) : undefined,
        open_weights: hub?.Name ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSupport(modalities?.input),
        }),
        pricing: isFree ? { input: 0, output: 0 } : undefined,
        modalities: compactObject({
          input: modalities?.input,
          output: modalities?.output,
        }),
      });
    });
  },
};
