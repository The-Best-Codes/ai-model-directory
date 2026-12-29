import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const devalueTypeTags = new Set(["Date", "Set", "Map", "BigInt"]);

const pageSchema = z.object({
  nodes: z.array(z.object({ data: z.array(z.unknown()).nullish() }).nullish()),
});

const libraryModelSchema = z.object({
  repoId: z.string(),
  href: z.string().startsWith("/library/"),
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

function specification(page: string, label: string) {
  return page.match(new RegExp(`^- \\*\\*${label}:\\*\\* (.+)$`, "m"))?.[1];
}

function parseModelPage(page: string) {
  const introduction = page.split("\n## Model APIs")[0] ?? "";
  const requestSupport = page.match(/Requests support ([^.]*)\./)?.[1] ?? "";

  return {
    context: integerGreaterThanZero(
      parseScaledNumber(specification(page, "Context") ?? ""),
    ),
    openWeights: /\bopen-weights? /i.test(introduction) || undefined,
    reasoning:
      specification(page, "Reasoning") !== undefined ||
      page.includes("reasoning_effort parameter") ||
      undefined,
    toolCall: /\btool calling\b/i.test(requestSupport) || undefined,
    structuredOutput:
      /\bstructured outputs?\b/i.test(requestSupport) || undefined,
  };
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

    if (models.length === 0) {
      throw new Error("Modal model library lists no Model API models");
    }

    progress?.tick(`modal.com/library/__data.json (${models.length})`, true);
    progress?.beginPhase("processing", models.length);

    const records = await mapWithConcurrency(models, 4, async (model) => {
      const page = parseModelPage(
        await fetchText(`https://modal.com${model.href}.md`, {
          label: `Modal model page error (${model.repoId})`,
        }),
      );
      progress?.tick(model.repoId, true);

      const input: ModelModality[] = [
        "text",
        ...(model.supportsVision ? (["image"] as const) : []),
        ...(model.supportsAudio ? (["audio"] as const) : []),
      ];

      return compactObject({
        id: model.repoId,
        name: model.name ?? model.repoId,
        open_weights: page.openWeights,
        features: compactObject({
          attachment: input.length > 1,
          reasoning: page.reasoning,
          tool_call: page.toolCall,
          structured_output: page.structuredOutput,
        }),
        pricing: compactObject({
          input: price(model.tokenRates?.promptMtok),
          output: price(model.tokenRates?.completionMtok),
          cache_read: price(model.tokenRates?.cachedPromptMtok),
        }),
        limit: compactObject({ context: page.context }),
        modalities: { input, output: ["text" as const] },
      });
    });

    if (records.every((record) => record.limit.context === undefined)) {
      throw new Error("Modal model page specifications not found");
    }

    return records;
  },
};
