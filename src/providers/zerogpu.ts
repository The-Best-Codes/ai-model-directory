import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { markdownTables } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl = "https://api.herogpu.com/v1/models";

const modelPageBaseUrl = "https://herogpu.com/models";

const capabilitiesUrl =
  "https://docs.herogpu.com/integrations/vercel-ai-sdk.md";

const modelPageConcurrency = 4;

const priceSchema = z.object({
  type: z.string(),
  unit: z.string().optional(),
  cost_usd: z.string(),
});

const modalitySchema = z.object({
  type: z.string(),
  supported_inputs: z
    .object({
      max_context_length: z.object({ value: z.number() }).optional(),
    })
    .optional(),
  max_length: z.object({ value: z.number() }).optional(),
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
  pricing: z.array(priceSchema).optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  hugging_face_id: z.string().nullish(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModality = z.infer<typeof modalitySchema>;
type ApiModel = z.infer<typeof apiModelSchema>;

function tokenPrice(
  modalities: readonly ApiModality[],
  type: string,
  modalityType = "text",
) {
  const entry = modalities
    .find((modality) => modality.type === modalityType)
    ?.pricing?.find((price) => price.type === type && price.unit === "token");

  return pricePerMillion(entry?.cost_usd);
}

function documentedId(model: ApiModel) {
  return model.name && /^[a-z0-9.-]+$/.test(model.name)
    ? model.name
    : model.id.slice(model.id.lastIndexOf("/") + 1);
}

async function fetchInputTypes(id: string) {
  const page = await fetchText(`${modelPageBaseUrl}/${id}.md`, {
    label: `Herogpu model page error (${id})`,
  });
  const inputTypes = page.match(/^- Input: (.+)$/m)?.[1]?.split(", ");

  if (
    !page.includes(`- Model ID: \`${id}\``) ||
    !filterModalities(inputTypes)
  ) {
    throw new Error(`Herogpu model page has no input modalities: ${id}`);
  }

  return inputTypes ?? [];
}

async function fetchCapabilities() {
  const text = await fetchText(capabilitiesUrl, {
    label: "Herogpu model capabilities docs error",
  });
  const table = markdownTables(text).find(
    ([header]) =>
      header?.join("|") ===
      "Model|Image input|Object generation|Tool usage|Tool streaming",
  );

  if (!table) {
    throw new Error("Herogpu model capabilities table was not found");
  }

  return new Map(
    table.slice(1).map(([id, image, structuredOutput, toolCall]) => [
      id,
      {
        image: image === "✅",
        structuredOutput: structuredOutput === "✅",
        toolCall: toolCall === "✅",
      },
    ]),
  );
}

export const zerogpuProvider: ProviderDefinition = {
  name: "zerogpu",
  outputDirectory: "data/providers/zerogpu/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Herogpu API error",
    });

    progress?.tick(`api.herogpu.com/v1/models (${response.data.length})`, true);

    const capabilities = await fetchCapabilities();

    progress?.tick(`docs.herogpu.com (${capabilities.size})`, true);

    const models = await mapWithConcurrency(
      response.data,
      modelPageConcurrency,
      async (model) => {
        const id = documentedId(model);
        const documented = capabilities.get(id);
        const inputTypes = [
          ...(await fetchInputTypes(id)),
          ...(documented?.image ? ["image"] : []),
        ];
        const outputTypes = model.output_modalities.map((entry) => entry.type);
        const textOutput = model.output_modalities.find(
          (entry) => entry.type === "text",
        );
        const parameters = textOutput?.supported_parameters ?? {};
        const context = model.input_modalities.find(
          (entry) => entry.type === "text",
        )?.supported_inputs?.max_context_length?.value;

        return compactObject({
          id: model.id,
          name: model.name ?? model.id,
          open_weights: model.hugging_face_id ? true : undefined,
          features: compactObject({
            attachment: hasAttachmentSource(inputTypes) || undefined,
            reasoning: "reasoning" in parameters || undefined,
            tool_call:
              "tools" in parameters || documented?.toolCall || undefined,
            structured_output:
              "structured_outputs" in parameters ||
              "response_format" in parameters ||
              documented?.structuredOutput ||
              undefined,
            temperature: "temperature" in parameters || undefined,
          }),
          pricing: compactObject({
            input:
              tokenPrice(model.input_modalities, "prompt") ??
              tokenPrice(model.output_modalities, "completion", "embeddings"),
            output: tokenPrice(model.output_modalities, "completion"),
            cache_read: tokenPrice(model.input_modalities, "cached_prompt"),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(context),
            output: integerGreaterThanZero(textOutput?.max_length?.value),
          }),
          modalities: compactObject({
            input: filterModalities(inputTypes),
            output: filterModalities(outputTypes),
          }),
        });
      },
    );

    progress?.tick(`herogpu.com/models (${models.length})`, true);

    return models;
  },
};
