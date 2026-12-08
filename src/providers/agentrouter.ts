import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import { openrouterProvider } from "./openrouter.ts";
import type { ProviderDefinition } from "./types.ts";

const priceBase = new Decimal(2);

const apiModelSchema = z.object({
  model_name: z.string(),
  quota_type: z.number().optional(),
  model_ratio: z.number().optional(),
  completion_ratio: z.number().optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function pricingFromRatios(model: z.infer<typeof apiModelSchema>) {
  if (
    model.quota_type !== 0 ||
    model.model_ratio === undefined ||
    model.model_ratio < 0
  ) {
    return undefined;
  }

  const input = priceBase.mul(model.model_ratio);
  const output =
    model.completion_ratio !== undefined && model.completion_ratio >= 0
      ? input.mul(model.completion_ratio).toNumber()
      : undefined;

  return compactObject({ input: input.toNumber(), output });
}

function normalizeKey(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[.:]/g, "-");
}

export const agentrouterProvider: ProviderDefinition = {
  name: "agentrouter",
  outputDirectory: "data/providers/agentrouter/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://agentrouter.org/api/pricing", {
      schema: responseSchema,
      label: "AgentRouter pricing API error",
    });

    progress?.tick(
      `agentrouter.org/api/pricing (${response.data.length})`,
      true,
    );

    const openrouterModels = await openrouterProvider.fetchModels();
    const openrouterByKey = new Map<string, ModelRecord>();

    for (const model of openrouterModels) {
      const key = normalizeKey(model.id);

      if (!openrouterByKey.has(key)) {
        openrouterByKey.set(key, model);
      }
    }

    progress?.tick(
      `openrouter.ai/api/v1/models (${openrouterModels.length})`,
      true,
    );

    return response.data.map((model) => {
      const matched = openrouterByKey.get(normalizeKey(model.model_name));

      return compactObject({
        id: model.model_name,
        name: matched?.name ?? model.model_name,
        knowledge_cutoff: matched?.knowledge_cutoff,
        release_date: matched?.release_date,
        open_weights: matched?.open_weights,
        features: matched?.features,
        pricing: pricingFromRatios(model),
        limit: matched?.limit,
        modalities: matched?.modalities,
      });
    });
  },
};
