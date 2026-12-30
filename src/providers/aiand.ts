import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { allModalities, hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number().optional(),
  context_window: z.number().optional(),
  max_output_tokens: z.number().nullish(),
  capabilities: z.array(z.string()).optional(),
  operations: z.array(z.string()).optional(),
  currency: z.string().optional(),
  input_per_1m: z.string().nullish(),
  output_per_1m: z.string().nullish(),
  cached_input_per_1m: z.string().nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

const catalogSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const videoModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  input_modes: z.array(z.string()).nullish(),
});

const videoResponseSchema = z.object({ data: z.array(videoModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;
type VideoModel = z.infer<typeof videoModelSchema>;

const modalityByCapability = new Map<string, ModelModality>([
  ["vision", "image"],
  ["document", "file"],
  ["video", "video"],
  ["audio", "audio"],
]);

const modalitiesByVideoInputMode = new Map<string, ModelModality[]>([
  ["text", ["text"]],
  ["frames", ["image"]],
  ["references", ["image", "audio", "video"]],
]);

function parsePrice(value: string | null | undefined): number | undefined {
  return value == null ? undefined : nonNegativeNumber(Number(value));
}

function inputModalities(
  capabilities: readonly string[] | undefined,
): ModelModality[] | undefined {
  if (!capabilities?.length) {
    return undefined;
  }

  const set = new Set<ModelModality>(["text"]);

  for (const capability of capabilities) {
    const modality = modalityByCapability.get(capability.toLowerCase());

    if (modality) {
      set.add(modality);
    }
  }

  return allModalities.filter((entry) => set.has(entry));
}

function buildRecord(model: ApiModel): ModelRecord {
  const capabilities = model.capabilities?.length
    ? model.capabilities
    : undefined;
  const input = inputModalities(capabilities);
  const usd = model.currency?.toLowerCase() === "usd";

  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    release_date: timestampFromUnixSeconds(model.created),
    open_weights: hasAnyString(model.operations, "chat") || undefined,
    features: compactObject({
      attachment: input ? input.length > 1 : undefined,
      reasoning: capabilities
        ? hasAnyString(capabilities, "reasoning") &&
          !model.reasoning_efforts?.every((effort) => effort === "none")
        : undefined,
      tool_call: capabilities
        ? hasAnyString(capabilities, "tool_calling")
        : undefined,
    }),
    pricing: usd
      ? compactObject({
          input: parsePrice(model.input_per_1m),
          output: parsePrice(model.output_per_1m),
          cache_read: parsePrice(model.cached_input_per_1m),
        })
      : undefined,
    limit: compactObject({
      context: integerGreaterThanZero(model.context_window),
      output: integerGreaterThanZero(model.max_output_tokens),
    }),
    modalities: compactObject({
      input,
      output: input ? (["text"] as ModelModality[]) : undefined,
    }),
  });
}

function buildVideoRecord(model: VideoModel): ModelRecord {
  const input = new Set(
    model.input_modes?.flatMap(
      (mode) => modalitiesByVideoInputMode.get(mode) ?? [],
    ),
  );

  return {
    id: model.id,
    name: model.name ?? model.id,
    modalities: compactObject({
      input:
        input.size > 0
          ? allModalities.filter((entry) => input.has(entry))
          : undefined,
      output: ["video"] as ModelModality[],
    }),
  };
}

export const aiandProvider: ProviderDefinition = {
  name: "aiand",
  outputDirectory: "data/providers/aiand/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const catalog = await fetchJson("https://api.aiand.com/v1/models", {
      schema: catalogSchema,
      label: "ai& API error",
    });

    progress?.tick(`api.aiand.com/v1/models (${catalog.data.length})`, true);

    const decisions = await fetchJson(
      "https://api.aiand.com/v1/models?operation=decisions",
      { schema: responseSchema, label: "ai& decisions models API error" },
    );

    progress?.tick(
      `api.aiand.com/v1/models?operation=decisions (${decisions.data.length})`,
      true,
    );

    const videos = await fetchJson("https://api.aiand.com/v1/videos/models", {
      schema: videoResponseSchema,
      label: "ai& video models API error",
    });

    progress?.tick(
      `api.aiand.com/v1/videos/models (${videos.data.length})`,
      true,
    );

    const catalogIds = new Set(catalog.data.map((model) => model.id));

    return [
      ...catalog.data.map(buildRecord),
      ...decisions.data
        .filter((model) => !catalogIds.has(model.id))
        .map(buildRecord),
      ...videos.data.map(buildVideoRecord),
    ];
  },
};
