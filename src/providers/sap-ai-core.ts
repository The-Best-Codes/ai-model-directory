import Decimal from "decimal.js";
import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson } from "../lib/http.ts";
import { timestampFromDateInput } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const isoDatePattern = /^\d{4}-\d{2}-\d{2}(?=$| \(latest\)$)/;

const contextUpperBoundPattern = /T\s*<\s*(\d+[KM])/g;

const apiModelSchema = z.object({
  model: z.string(),
  version: z.string(),
  retirementDate: z.string(),
  retired: z.string(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isRetired(model: ApiModel, today: string) {
  const retirementDate = model.retirementDate.trim().match(isoDatePattern)?.[0];

  return (
    model.retired.trim().toLowerCase() === "yes" ||
    (retirementDate !== undefined && retirementDate <= today)
  );
}

function releaseDate(version: string) {
  const date = version.trim().match(isoDatePattern)?.[0];

  return date ? timestampFromDateInput(date) : undefined;
}

function contextLimit(version: string) {
  const bounds = [...version.matchAll(contextUpperBoundPattern)].flatMap(
    ([, bound]) => parseScaledNumber(bound ?? "") ?? [],
  );

  return bounds.length > 0 ? Decimal.max(...bounds).toNumber() : undefined;
}

export const sapAiCoreProvider: ProviderDefinition = {
  name: "sap-ai-core",
  outputDirectory: "data/providers/sap-ai-core/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://raw.githubusercontent.com/SAP/ai-sdk-js/main/scripts/sap-models.json",
      { schema: responseSchema, label: "SAP AI Core models list error" },
    );

    const today = new Date().toISOString().slice(0, 10);
    const models = new Map(
      response.models
        .filter((model) => !isRetired(model, today))
        .map((model) => [model.model, model]),
    );

    if (models.size === 0) {
      throw new Error("SAP AI Core models list returned no available models");
    }

    progress?.tick(
      `github.com/SAP/ai-sdk-js sap-models.json (${models.size})`,
      true,
    );

    return [...models].map(([id, { version }]) =>
      compactObject({
        id,
        name: id,
        release_date: releaseDate(version),
        limit: compactObject({ context: contextLimit(version) }),
      }),
    );
  },
};
