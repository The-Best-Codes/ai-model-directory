import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiHost = "coding-intl.dashscope.aliyuncs.com";
const docsUrl = "https://www.alibabacloud.com/help/en/model-studio";
const openCodeDocsUrl = `${docsUrl}/opencode.md`;
const faqDocsUrl = `${docsUrl}/coding-plan-faq.md`;

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const documentedModelSchema = z.object({
  name: z.string().optional(),
  modalities: z
    .object({
      input: z.array(z.string()).optional(),
      output: z.array(z.string()).optional(),
    })
    .optional(),
  limit: z
    .object({
      context: z.number().optional(),
      output: z.number().optional(),
    })
    .optional(),
});

const openCodeConfigSchema = z.object({
  provider: z.record(
    z.string(),
    z.object({
      options: z.object({ baseURL: z.string() }),
      models: z.record(z.string(), documentedModelSchema),
    }),
  ),
});

function parseDocumentedModels(documentation: string) {
  const config = [...documentation.matchAll(/```json\s([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((block) => block.includes(`https://${apiHost}/`));

  if (!config) {
    throw new Error("Alibaba Coding Plan OpenCode configuration was not found");
  }

  const models = Object.values(
    openCodeConfigSchema.parse(JSON.parse(config)).provider,
  )
    .filter((provider) => provider.options.baseURL.includes(apiHost))
    .flatMap((provider) => Object.entries(provider.models));

  if (models.length === 0) {
    throw new Error("Alibaba Coding Plan OpenCode configuration has no models");
  }

  return new Map(models);
}

function parseThinkingModelIds(documentation: string) {
  const table = documentation
    .match(/<table[\s\S]*?<\/table>/g)
    ?.find((value) => value.includes("Maximum Chain-of-Thought"));
  const ids = [...(table?.matchAll(/<tr><td[^>]*><p>([^<]+)<\/p>/g) ?? [])].map(
    (match) => match[1]?.trim(),
  );

  if (ids.length === 0) {
    throw new Error("Alibaba Coding Plan thinking models table was not found");
  }

  return new Set(ids);
}

export const alibabaCodingPlanProvider: ProviderDefinition = {
  name: "alibaba-coding-plan",
  outputDirectory: "data/providers/alibaba-coding-plan/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(`https://${apiHost}/v1/models`, {
      schema: responseSchema,
      label: "Alibaba Coding Plan API error",
    });

    progress?.tick(`${apiHost}/v1/models (${response.data.length})`, true);

    const documentedModels = parseDocumentedModels(
      await fetchText(openCodeDocsUrl, {
        label: "Alibaba Coding Plan OpenCode docs error",
      }),
    );

    progress?.tick(`${openCodeDocsUrl} (${documentedModels.size})`, true);

    const thinkingModelIds = parseThinkingModelIds(
      await fetchText(faqDocsUrl, {
        label: "Alibaba Coding Plan FAQ docs error",
      }),
    );

    progress?.tick(`${faqDocsUrl} (${thinkingModelIds.size})`, true);

    return response.data.map(({ id }) => {
      const documented = documentedModels.get(id);

      return compactObject({
        id,
        name: documented?.name ?? id,
        features: compactObject({
          attachment: hasAttachmentSource(documented?.modalities?.input),
          reasoning: thinkingModelIds.has(id) || undefined,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(documented?.limit?.context),
          output: integerGreaterThanZero(documented?.limit?.output),
        }),
        modalities: compactObject({
          input: filterModalities(documented?.modalities?.input),
          output: filterModalities(documented?.modalities?.output),
        }),
      });
    });
  },
};
