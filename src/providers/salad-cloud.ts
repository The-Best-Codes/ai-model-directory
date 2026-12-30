import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { nonNegativeNumber } from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingRowPattern =
  /^\|\s*`([^`]+)`\s*\|\s*\\?\$([\d.]+)\s*\|\s*\\?\$([\d.]+)\s*\|$/gm;

const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })).min(1),
});

function parsePricing(markdown: string) {
  const pricing = new Map<string, { input?: number; output?: number }>();

  for (const [, id, input, output] of markdown.matchAll(pricingRowPattern)) {
    if (id && input && output) {
      pricing.set(id, {
        input: nonNegativeNumber(Number(input)),
        output: nonNegativeNumber(Number(output)),
      });
    }
  }

  if (pricing.size === 0) {
    throw new Error("SaladCloud AI Gateway pricing table was not found");
  }

  return pricing;
}

function parseModelDetails(markdown: string) {
  const sharedFeatures = markdown.match(/^\* All models support text.*$/m)?.[0];

  if (!sharedFeatures) {
    throw new Error("SaladCloud AI Gateway shared features were not found");
  }

  const details = new Map<string, Omit<ModelRecord, "id">>();

  for (const table of markdownTables(markdown)) {
    const properties = new Map(table.map(([key, value]) => [key, value]));
    const id = properties.get("Model ID");

    if (!id) {
      continue;
    }

    const input = filterModalities(properties.get("Input")?.split(","));

    details.set(
      id,
      compactObject({
        name: properties.get("Model name"),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: /\breasoning\b/.test(sharedFeatures) || undefined,
          tool_call: /\btool calling\b/.test(sharedFeatures) || undefined,
          structured_output:
            /\bstructured outputs?\b/.test(sharedFeatures) || undefined,
        }),
        limit: compactObject({
          context: parseScaledNumber(properties.get("Context window") ?? ""),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(properties.get("Output")?.split(",")),
        }),
      }),
    );
  }

  if (details.size === 0) {
    throw new Error("SaladCloud AI Gateway model tables were not found");
  }

  return details;
}

export const saladCloudProvider: ProviderDefinition = {
  name: "salad-cloud",
  outputDirectory: "data/providers/salad-cloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://ai.salad.cloud/v1/models", {
      schema: modelsResponseSchema,
      label: "SaladCloud AI Gateway models API error",
    });

    progress?.tick(`ai.salad.cloud/v1/models (${response.data.length})`, true);

    const pricing = parsePricing(
      await fetchText(
        "https://docs.salad.com/ai-gateway/reference/pricing.md",
        { label: "SaladCloud AI Gateway pricing page error" },
      ),
    );

    progress?.tick(
      `docs.salad.com/ai-gateway/reference/pricing.md (${pricing.size})`,
      true,
    );

    const details = parseModelDetails(
      await fetchText("https://docs.salad.com/ai-gateway/reference/models.md", {
        label: "SaladCloud AI Gateway models page error",
      }),
    );

    progress?.tick(
      `docs.salad.com/ai-gateway/reference/models.md (${details.size})`,
      true,
    );

    return response.data.map((model) =>
      compactObject({
        id: model.id,
        name: model.id,
        ...details.get(model.id),
        open_weights: true,
        pricing: compactObject(pricing.get(model.id) ?? {}),
      }),
    );
  },
};
