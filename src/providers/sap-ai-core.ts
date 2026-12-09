import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ProviderDefinition } from "./types.ts";

const isoDatePattern = /^\d{4}-\d{2}-\d{2}/;

const apiModelSchema = z.object({
  model: z.string(),
  retirementDate: z.string(),
  retired: z.string(),
});

const responseSchema = z.object({ models: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isRetired(model: ApiModel, today: string) {
  const retirementDate = model.retirementDate.match(isoDatePattern)?.[0];

  return (
    model.retired.trim().toLowerCase() === "yes" ||
    (retirementDate !== undefined && retirementDate <= today)
  );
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
    const ids = [
      ...new Set(
        response.models
          .filter((model) => !isRetired(model, today))
          .map((model) => model.model),
      ),
    ];

    progress?.tick(
      `github.com/SAP/ai-sdk-js sap-models.json (${ids.length})`,
      true,
    );

    return ids.map((id) => compactObject({ id, name: id }));
  },
};
