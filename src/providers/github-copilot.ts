import { z } from "zod";

import { markdownTables, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText, withBearerToken } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const pricingUrl =
  "https://docs.github.com/api/article/body?pathname=/en/copilot/reference/copilot-billing/models-and-pricing";

const pricingColumns = {
  Input: "input",
  "Text input": "input",
  "Cached input": "cache_read",
  "Cached text input": "cache_read",
  "Cache write": "cache_write",
  Output: "output",
} as const;

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  preview: z.boolean().optional(),
  capabilities: z.object({
    type: z.string().optional(),
    limits: z
      .object({
        max_context_window_tokens: z.number().nullish().optional(),
        max_output_tokens: z.number().nullish().optional(),
        max_prompt_tokens: z.number().nullish().optional(),
        vision: z
          .object({
            max_prompt_images: z.number().nullish().optional(),
          })
          .nullish()
          .optional(),
      })
      .nullish()
      .optional(),
    supports: z
      .object({
        adaptive_thinking: z.boolean().optional(),
        max_thinking_budget: z.number().nullish(),
        parallel_tool_calls: z.boolean().optional(),
        reasoning_effort: z.array(z.string()).optional(),
        streaming: z.boolean().optional(),
        structured_outputs: z.boolean().optional(),
        thinking: z.boolean().optional(),
        tool_calls: z.boolean().optional(),
        vision: z.boolean().optional(),
      })
      .nullish()
      .optional(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

type DocumentedModel = {
  generatesImages: boolean;
  pricing: Partial<
    Record<(typeof pricingColumns)[keyof typeof pricingColumns], number>
  >;
};

function parseDocumentedModels(markdown: string) {
  const models = new Map<string, DocumentedModel>();

  for (const [header = [], ...rows] of markdownTables(markdown)) {
    const generatesImages = header.includes("Image output");

    if (
      header[0] !== "Model" ||
      !(header.includes("Output") || generatesImages)
    )
      continue;

    const tierColumn = header.indexOf("Tier");

    for (const row of rows) {
      const name = row[0]?.replace(/\[\^[^\]]*\]/g, "").trim();

      if (!name || (tierColumn !== -1 && row[tierColumn] !== "Default"))
        continue;

      const pricing = compactObject(
        Object.fromEntries(
          Object.entries(pricingColumns).flatMap(([column, field]) => {
            const index = header.indexOf(column);
            return index === -1
              ? []
              : [[field, parseScaledNumber(row[index] ?? "")]];
          }),
        ),
      );

      models.set(name, { generatesImages, pricing });
    }
  }

  if (models.size === 0) {
    throw new Error("GitHub Copilot pricing tables were not found");
  }

  return models;
}

function supportsReasoning(supports: ApiModel["capabilities"]["supports"]) {
  return supports?.reasoning_effort?.length ||
    supports?.thinking ||
    supports?.adaptive_thinking ||
    supports?.max_thinking_budget
    ? true
    : undefined;
}

export const githubCopilotProvider: ProviderDefinition = {
  name: "github-copilot",
  outputDirectory: "data/providers/github-copilot/models",
  async fetchModels(progress) {
    const apiKey = process.env.GITHUB_TOKEN ?? process.env.COPILOT_GITHUB_TOKEN;

    if (!apiKey) {
      throw new Error("GITHUB_TOKEN or COPILOT_GITHUB_TOKEN is not set");
    }

    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.githubcopilot.com/models", {
      schema: responseSchema,
      headers: withBearerToken(apiKey),
      label: "GitHub Copilot API error",
    });

    progress?.tick(
      `api.githubcopilot.com/models (${response.data.length})`,
      true,
    );

    const documentedModels = parseDocumentedModels(
      await fetchText(pricingUrl, {
        label: "GitHub Copilot pricing docs error",
      }),
    );

    progress?.tick(
      `docs.github.com/models-and-pricing (${documentedModels.size})`,
      true,
    );

    return response.data.map((model) => {
      const documented = documentedModels.get(model.name);
      const supports = model.capabilities.supports;
      const limits = model.capabilities.limits;
      const input: ModelModality[] =
        supports?.vision || documented?.generatesImages
          ? ["text", "image"]
          : ["text"];
      const output: ModelModality[] | undefined =
        model.capabilities.type === "embeddings"
          ? undefined
          : [documented?.generatesImages ? "image" : "text"];

      return compactObject({
        id: model.id,
        name: model.name,
        features: compactObject({
          attachment: supports?.vision,
          reasoning: supportsReasoning(supports),
          structured_output: supports?.structured_outputs,
          tool_call: supports?.tool_calls || supports?.parallel_tool_calls,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(limits?.max_context_window_tokens),
          input: integerGreaterThanZero(limits?.max_prompt_tokens),
          output: integerGreaterThanZero(limits?.max_output_tokens),
        }),
        modalities: compactObject({
          input,
          output,
        }),
        pricing: documented?.pricing,
      });
    });
  },
};
