import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://coding.dashscope.aliyuncs.com/v1/models";
const configDocsUrl = "https://help.aliyun.com/zh/model-studio/opencode.md";
const faqDocsUrl = "https://help.aliyun.com/zh/model-studio/coding-plan-faq.md";

const apiModelSchema = z.object({
  id: z.string(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const configSchema = z.object({
  provider: z.object({
    "bailian-coding-plan": z.object({
      models: z.record(
        z.string(),
        z.object({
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
        }),
      ),
    }),
  }),
});

function parseConfigModels(documentation: string) {
  const config = [...documentation.matchAll(/```json\s*([\s\S]*?)```/g)]
    .map(([, block]) => block ?? "")
    .find((block) => block.includes('"bailian-coding-plan"'));

  if (!config) {
    throw new Error(
      "Alibaba Coding Plan (China) model configuration not found",
    );
  }

  return new Map(
    Object.entries(
      configSchema.parse(JSON.parse(config)).provider["bailian-coding-plan"]
        .models,
    ),
  );
}

function parseThinkingModelIds(documentation: string) {
  const table = documentation
    .match(/<table(?:(?!<\/table>)[\s\S])*<\/table>/g)
    ?.find((candidate) => candidate.includes("最大思维链长度"));
  const ids = [
    ...(table ?? "").matchAll(/<tr><td[^>]*><p>([^<]+)<\/p><\/td>/g),
  ].map(([, id]) => id?.trim());

  if (ids.length === 0) {
    throw new Error("Alibaba Coding Plan (China) thinking models not found");
  }

  return new Set(ids);
}

export const alibabaCodingPlanCnProvider: ProviderDefinition = {
  name: "alibaba-coding-plan-cn",
  outputDirectory: "data/providers/alibaba-coding-plan-cn/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Alibaba Coding Plan (China) API error",
    });

    progress?.tick(
      `coding.dashscope.aliyuncs.com/v1/models (${response.data.length})`,
      true,
    );

    const configModels = parseConfigModels(
      await fetchText(configDocsUrl, {
        label: "Alibaba Coding Plan (China) configuration docs error",
      }),
    );
    progress?.tick(configDocsUrl, true);

    const thinkingModelIds = parseThinkingModelIds(
      await fetchText(faqDocsUrl, {
        label: "Alibaba Coding Plan (China) FAQ docs error",
      }),
    );
    progress?.tick(faqDocsUrl, true);

    return response.data.map(({ id }) => {
      const config = configModels.get(id);
      const input = filterModalities(config?.modalities?.input);

      return compactObject({
        id,
        name: config?.name ?? id,
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: thinkingModelIds.has(id) || undefined,
        }),
        limit: compactObject({
          context: integerGreaterThanZero(config?.limit?.context),
          output: integerGreaterThanZero(config?.limit?.output),
        }),
        modalities: compactObject({
          input,
          output: filterModalities(config?.modalities?.output),
        }),
      });
    });
  },
};
