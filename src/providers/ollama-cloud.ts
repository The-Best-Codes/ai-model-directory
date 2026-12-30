import { z } from "zod";

import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import { hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingUrl = "https://ollama.com/pricing";

const structuredOutputsUrl =
  "https://docs.ollama.com/capabilities/structured-outputs.md";

const apiModelSchema = z.object({
  id: z.string(),
  created: z.number(),
  owned_by: z.string(),
});

const listResponseSchema = z.object({
  object: z.literal("list"),
  data: z.array(apiModelSchema),
});

const modelDetailsSchema = z.object({
  model_info: z.record(z.string(), z.unknown()),
  capabilities: z.array(z.string()),
  modified_at: z.string().optional(),
});

function fetchModelDetails(modelId: string) {
  return fetchJson("https://ollama.com/api/show", {
    schema: modelDetailsSchema,
    headers: { "Content-Type": "application/json" },
    init: { method: "POST", body: JSON.stringify({ model: modelId }) },
    label: `Ollama model details error for ${modelId}`,
  });
}

function parsePricing(html: string) {
  const rows = (html.match(/<tr\b[\s\S]*?<\/tr>/g) ?? []).map((row) =>
    [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) =>
      (cell[1] ?? "").replace(/<[^>]*>/g, "").trim(),
    ),
  );
  const headerIndex = rows.findIndex(
    (row) => row.join("|") === "Model|Input|Cached input|Output",
  );
  const pricing = new Map<string, NonNullable<ModelRecord["pricing"]>>();

  if (headerIndex !== -1) {
    for (const [model, input, cached, output] of rows.slice(headerIndex + 1)) {
      if (!model || output === undefined) break;

      pricing.set(
        model,
        compactObject({
          input: parseScaledNumber(input ?? ""),
          cache_read: parseScaledNumber(cached ?? ""),
          output: parseScaledNumber(output),
        }),
      );
    }
  }

  if (pricing.size === 0) {
    throw new Error("Ollama model pricing table was not found");
  }

  return pricing;
}

function findPricing(pricing: ReturnType<typeof parsePricing>, id: string) {
  const family = id.split(":")[0] ?? id;

  for (const name of [id, family]) {
    const match = pricing.get(`${name} (Off-Peak)`) ?? pricing.get(name);

    if (match) return match;
  }

  return undefined;
}

function findContextLength(
  modelInfo: Record<string, unknown>,
): number | undefined {
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length") && typeof value === "number") {
      return value;
    }
  }
  return undefined;
}

function parseCapabilities(capabilities: string[]): {
  features: NonNullable<ModelRecord["features"]>;
  modalities: NonNullable<ModelRecord["modalities"]>;
} {
  const features: NonNullable<ModelRecord["features"]> = {};
  const modalities: { input: ModelModality[]; output: ModelModality[] } = {
    input: ["text" as ModelModality],
    output: ["text" as ModelModality],
  };

  const capsLower = capabilities.map((c) => c.toLowerCase());

  if (capsLower.includes("thinking")) {
    features.reasoning = true;
  }

  if (capsLower.includes("tools")) {
    features.tool_call = true;
  }

  if (capsLower.includes("vision")) {
    modalities.input.push("image");
  }

  if (capabilities.length > 0) {
    features.attachment = hasAttachmentSupport(modalities.input);
  }

  return { features, modalities };
}

export const ollamaCloudProvider: ProviderDefinition = {
  name: "ollama-cloud",
  outputDirectory: "data/providers/ollama-cloud/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const listResponse = await fetchJson("https://ollama.com/v1/models", {
      schema: listResponseSchema,
      label: "Ollama models list error",
    });

    if (listResponse.data.length === 0) {
      throw new Error("Ollama models list returned no models");
    }

    progress?.tick(`ollama.com/v1/models (${listResponse.data.length})`, true);

    const pricing = parsePricing(
      await fetchText(pricingUrl, { label: "Ollama pricing page error" }),
    );

    progress?.tick(`ollama.com/pricing (${pricing.size})`, true);

    const structuredOutput =
      /cloud currently does not support structured outputs/i.test(
        await fetchText(structuredOutputsUrl, {
          label: "Ollama structured outputs docs error",
        }),
      )
        ? false
        : undefined;

    progress?.tick("docs.ollama.com/capabilities/structured-outputs", true);

    progress?.beginPhase("fetching details", listResponse.data.length);

    const detailsResults = await Promise.all(
      listResponse.data.map(async (model) => {
        const details = await fetchModelDetails(model.id);
        progress?.tick(model.id, true);
        return { model, details };
      }),
    );

    return detailsResults.map(({ model, details }) => {
      const { features, modalities } = parseCapabilities(details.capabilities);

      return compactObject({
        id: model.id,
        name: model.id,
        release_date:
          model.created > 0
            ? timestampFromUnixSeconds(model.created)
            : undefined,
        last_updated: details.modified_at
          ? timestampFromDateInput(details.modified_at, { rejectEpoch: true })
          : undefined,
        features: compactObject({
          ...features,
          structured_output: structuredOutput,
        }),
        pricing: findPricing(pricing, model.id),
        limit: compactObject({
          context: integerGreaterThanZero(
            findContextLength(details.model_info),
          ),
        }),
        modalities: compactObject(modalities),
      });
    });
  },
};
