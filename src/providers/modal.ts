import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const devalueTypeTags = new Set(["Date", "Set", "Map", "BigInt"]);

const pageSchema = z.object({
  nodes: z.array(z.object({ data: z.array(z.unknown()).nullish() }).nullish()),
});

const libraryModelSchema = z.object({
  repoId: z.string(),
  name: z.string().nullish(),
  supportsVision: z.boolean().nullish(),
  supportsAudio: z.boolean().nullish(),
  comingSoon: z.boolean(),
  shared: z.boolean(),
  tokenRates: z
    .object({
      promptMtok: z.string().nullish(),
      cachedPromptMtok: z.string().nullish(),
      completionMtok: z.string().nullish(),
    })
    .nullish(),
});

const libraryNodeSchema = z.object({ models: z.array(libraryModelSchema) });

function decodeDevalue(values: unknown[]) {
  const decoded = new Map<number, unknown>();

  function resolve(index: unknown): unknown {
    if (typeof index !== "number" || index < 0) {
      return undefined;
    }

    if (decoded.has(index)) {
      return decoded.get(index);
    }

    const value = values[index];

    if (Array.isArray(value)) {
      if (typeof value[0] === "string" && devalueTypeTags.has(value[0])) {
        return value[1];
      }

      const result: unknown[] = [];
      decoded.set(index, result);
      result.push(...value.map(resolve));
      return result;
    }

    if (value !== null && typeof value === "object") {
      const result: Record<string, unknown> = {};
      decoded.set(index, result);

      for (const [key, child] of Object.entries(value)) {
        result[key] = resolve(child);
      }

      return result;
    }

    return value;
  }

  return resolve(0);
}

function price(value: string | null | undefined) {
  return value ? nonNegativeNumber(Number(value)) : undefined;
}

export const modalProvider: ProviderDefinition = {
  name: "modal",
  outputDirectory: "data/providers/modal/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const page = await fetchJson("https://modal.com/library/__data.json", {
      schema: pageSchema,
      label: "Modal model library error",
    });

    const library = page.nodes
      .map((node) =>
        libraryNodeSchema.safeParse(decodeDevalue(node?.data ?? [])),
      )
      .find((result) => result.success)?.data;

    if (!library) {
      throw new Error("Modal model library data not found");
    }

    const models = library.models.filter(
      (model) => model.shared && !model.comingSoon,
    );

    progress?.tick(`modal.com/library/__data.json (${models.length})`, true);

    return models.map((model) => {
      const input: ModelModality[] = [
        "text",
        ...(model.supportsVision ? (["image"] as const) : []),
        ...(model.supportsAudio ? (["audio"] as const) : []),
      ];

      return compactObject({
        id: model.repoId,
        name: model.name ?? model.repoId,
        features: { attachment: input.length > 1 },
        pricing: compactObject({
          input: price(model.tokenRates?.promptMtok),
          output: price(model.tokenRates?.completionMtok),
          cache_read: price(model.tokenRates?.cachedPromptMtok),
        }),
        modalities: { input, output: ["text" as const] },
      });
    });
  },
};
