import Decimal from "decimal.js";
import { z } from "zod";

import {
  documentationTimestamp,
  markdownTables,
  parseScaledNumber,
} from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const docsUrl = "https://docs.subq.ai/markdown/using-the-api";

const contextUnits = { K: 1024, M: 1_000_000 } as const;

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type DocumentedModel = Omit<ModelRecord, "id">;

function parseContext(value: string | undefined): number | undefined {
  const match = value?.match(/^([\d.]+)([KM]) tokens/);

  return match?.[1]
    ? new Decimal(match[1])
        .mul(contextUnits[match[2] as keyof typeof contextUnits])
        .toNumber()
    : undefined;
}

function parsePricing(value: string | undefined): ModelRecord["pricing"] {
  const prices = new Map(
    [...(value ?? "").matchAll(/([A-Z][a-z ]+) \(([^)]+)\)/g)].map(
      ([, label, price]) => [label, parseScaledNumber(price ?? "")],
    ),
  );

  return compactObject({
    input: prices.get("Text input"),
    output: prices.get("Output"),
    cache_read: prices.get("Cached input"),
  });
}

function parseModalities(
  value: string | undefined,
  acceptsFiles: boolean,
): ModelRecord["modalities"] {
  const entries = [...(value ?? "").matchAll(/(\w+) \(([^)]+)\)/g)];
  const supporting = (direction: string) =>
    entries
      .filter(([, , directions]) => directions?.includes(direction))
      .map(([, modality]) => modality ?? "");

  return compactObject({
    input: filterModalities([
      ...supporting("input"),
      ...(acceptsFiles ? ["file"] : []),
    ]),
    output: filterModalities(supporting("output")),
  });
}

function parseDocumentedModels(text: string): Map<string, DocumentedModel> {
  const models = new Map<string, DocumentedModel>();
  const savantHasFixedTemperature =
    /Savant always[^.]*\ssamples\s+at\s+temperature\s+`1`/.test(text);

  for (const section of text.split(/^## /m).slice(1)) {
    const name = section.split("\n")[0]?.trim() ?? "";
    const attributes = new Map(
      [...section.matchAll(/^- ([A-Z][\w ]+): (.+)$/gm)].map(
        ([, label, value]) => [label, value],
      ),
    );
    const ids = ["Model ID", "Alias"].flatMap((label) =>
      [...(attributes.get(label) ?? "").matchAll(/`([^`]+)`/g)].map(
        ([, id]) => id ?? "",
      ),
    );
    const features = attributes.get("Features") ?? "";
    const supports = (feature: string) =>
      features.includes(`[${feature}]`) || undefined;
    const model: DocumentedModel = {
      name,
      features: compactObject({
        attachment: supports("Files") ?? supports("Images"),
        reasoning: supports("Reasoning"),
        tool_call: supports("Function calling"),
        structured_output: supports("Structured outputs"),
        temperature:
          savantHasFixedTemperature && name.includes("Savant")
            ? false
            : undefined,
      }),
      pricing: parsePricing(attributes.get("Pricing")),
      limit: compactObject({
        context: parseContext(attributes.get("Context window")),
      }),
      modalities: parseModalities(
        attributes.get("Modalities"),
        supports("Files") ?? false,
      ),
    };

    for (const id of ids) {
      models.set(id, model);
    }
  }

  if (
    ![...models.values()].some(
      ({ pricing, limit }) => pricing?.input !== undefined && limit?.context,
    )
  ) {
    throw new Error("SubQ models docs contained no prices or context windows");
  }

  return models;
}

function parseRetiredIds(text: string): Set<string> {
  const table = markdownTables(text).find(
    ([header]) => header?.[1] === "Shutdown date",
  );
  const now = new Decimal(Date.now()).div(1000);

  return new Set(
    (table ?? []).slice(1).flatMap(([id, shutdownDate]) => {
      const timestamp = documentationTimestamp(shutdownDate);

      return id && timestamp && now.gte(timestamp) ? [id] : [];
    }),
  );
}

function parseReleaseDates(text: string): Map<string, string> {
  const dates = new Map<string, string>();

  for (const section of text.split(/^## /m).slice(1)) {
    const timestamp = documentationTimestamp(section.split("\n")[0]);

    for (const [line] of section.matchAll(/^`subq-.*$/gm)) {
      const released = line.split(/Retired:|Deprecated:/)[0] ?? "";

      for (const [, id] of released.matchAll(/`(subq-[^`]+)`/g)) {
        if (id && timestamp && !dates.has(id)) {
          dates.set(id, timestamp);
        }
      }
    }
  }

  if (dates.size === 0) {
    throw new Error("SubQ release notes contained no model release dates");
  }

  return dates;
}

export const subqProvider: ProviderDefinition = {
  name: "subq",
  outputDirectory: "data/providers/subq/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://api.subq.ai/v1/models", {
      schema: responseSchema,
      label: "SubQ API error",
    });

    progress?.tick(`api.subq.ai/v1/models (${response.data.length})`, true);

    const modelsText = await fetchText(`${docsUrl}/models.md`, {
      label: "SubQ models docs error",
    });
    const documentedModels = parseDocumentedModels(modelsText);
    const retiredIds = parseRetiredIds(modelsText);

    progress?.tick(
      `docs.subq.ai/using-the-api/models (${documentedModels.size})`,
      true,
    );

    const releaseDates = parseReleaseDates(
      await fetchText(`${docsUrl}/release-notes.md`, {
        label: "SubQ release notes error",
      }),
    );

    progress?.tick(
      `docs.subq.ai/using-the-api/release-notes (${releaseDates.size})`,
      true,
    );

    return response.data
      .filter((model) => !retiredIds.has(model.id))
      .map((model) => {
        const documented = documentedModels.get(model.id);
        const apiName = model.name === model.id ? undefined : model.name;

        return compactObject({
          ...documented,
          id: model.id,
          name: apiName ?? documented?.name ?? model.id,
          release_date: releaseDates.get(model.id),
        });
      });
  },
};
