import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { timestampFromDateInput } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), mode: z.string().nullish() }))
    .min(1),
});

const hubModelSchema = z.object({
  id: z.string(),
  private: z.boolean(),
  createdAt: z.string(),
  pipeline_tag: z.string().optional(),
  tags: z.array(z.string()),
});

type HubModel = z.infer<typeof hubModelSchema>;

const hubRepositoryAliases: Record<string, string | undefined> = {
  "aisingapore/SEA-Guard": "aisingapore/Gemma-SEA-Guard-12B-2602",
};

async function fetchHubModels(
  repositories: readonly string[],
): Promise<Map<string, HubModel>> {
  const authors = new Set(
    repositories.flatMap((id) => (id.includes("/") ? [id.split("/")[0]!] : [])),
  );
  const models = await mapWithConcurrency([...authors], 4, (author) =>
    fetchJson(
      `https://huggingface.co/api/models?author=${encodeURIComponent(author)}&limit=1000`,
      {
        schema: z.array(hubModelSchema),
        label: `Hugging Face models error (${author})`,
      },
    ),
  );

  return new Map(
    models
      .flat()
      .filter((model) => !model.private)
      .map((model) => [model.id, model]),
  );
}

function parseContext(card: string): number | undefined {
  const value = card.match(
    /^[*-] (?:\*\*)?Context length:(?:\*\*)?\s*(\d[\d,.]*[KM]?)\b/im,
  )?.[1];

  return value ? parseScaledNumber(value) : undefined;
}

function buildModalities(
  mode: string | null | undefined,
  hubModel: HubModel | undefined,
): ModelRecord["modalities"] {
  if (mode === "embedding") {
    return { input: ["text"] };
  }

  if (hubModel?.tags.includes("image-text-to-text")) {
    return { input: ["text", "image"], output: ["text"] };
  }

  return hubModel?.pipeline_tag === "text-generation"
    ? { input: ["text"], output: ["text"] }
    : undefined;
}

export const seaLionProvider: ProviderDefinition = {
  name: "sea-lion",
  outputDirectory: "data/providers/sea-lion/models",
  async fetchModels(progress) {
    const apiKey = process.env.SEA_LION_API_KEY;

    if (!apiKey) {
      throw new Error("SEA_LION_API_KEY is not set");
    }

    progress?.beginPhase("fetching", 3);
    const response = await fetchJson("https://api.sea-lion.ai/v1/models", {
      schema: responseSchema,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "SEA-LION models API error",
    });
    progress?.tick(
      `https://api.sea-lion.ai/v1/models (${response.data.length})`,
      true,
    );
    const isFree = /\bour free APIs\b/i.test(
      await fetchText("https://docs.sea-lion.ai/overview/readme/faq.md", {
        label: "SEA-LION FAQ error",
      }),
    );
    progress?.tick("docs.sea-lion.ai/overview/readme/faq.md", isFree);
    const hubModels = await fetchHubModels(
      response.data.map(({ id }) => hubRepositoryAliases[id] ?? id),
    );
    progress?.tick(`huggingface.co/api/models (${hubModels.size})`, true);
    progress?.beginPhase("scraping", response.data.length);

    const models = await mapWithConcurrency(
      response.data,
      4,
      async ({ id, mode }) => {
        const hubModel = hubModels.get(hubRepositoryAliases[id] ?? id);
        const card = hubModel
          ? await fetchText(
              `https://huggingface.co/${hubModel.id}/raw/main/README.md`,
              { label: `SEA-LION model card error (${id})` },
            )
          : "";
        const context = parseContext(card);
        const modalities = buildModalities(mode, hubModel);

        progress?.tick(id, context !== undefined);

        return compactObject({
          id,
          name: id.slice(id.indexOf("/") + 1),
          release_date:
            hubModel?.id === id
              ? timestampFromDateInput(hubModel.createdAt)
              : undefined,
          open_weights: hubModel?.tags.includes("safetensors") || undefined,
          features: compactObject({
            attachment: modalities?.input?.includes("image") || undefined,
            reasoning: card.includes("enable_thinking") || undefined,
            tool_call: /\btools=tools\b/i.test(card) || undefined,
          }),
          pricing: isFree ? { input: 0, output: 0 } : undefined,
          limit: compactObject({ context }),
          modalities,
        });
      },
    );

    if (models.every((model) => model.limit.context === undefined)) {
      throw new Error("SEA-LION model cards contained no context lengths");
    }

    return models;
  },
};
