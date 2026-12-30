import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";

const apiModelSchema = z.object({
  model_id: z.string(),
  type: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  context_window: z.number().nullish(),
  deprecated: z.boolean().nullish(),
  price_in: z.number().nullish(),
  price_out: z.number().nullish(),
  supported_reasoning_efforts: z.array(z.string()).nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const modalitiesByCapability: Record<
  string,
  { input: ModelModality[]; output?: ModelModality[] }
> = {
  embedding: { input: ["text"] },
  image_generation: { input: ["text"], output: ["image"] },
  transcription: { input: ["audio"], output: ["text"] },
};

function positivePrice(value: number | null | undefined): number | undefined {
  const price = nonNegativeNumber(value);

  return price !== undefined && price > 0 ? price : undefined;
}

function openWeights(model: ApiModel): boolean | undefined {
  if (model.type === "open") {
    return true;
  }

  return model.type === "prop" ? false : undefined;
}

function buildChatRecord(model: ApiModel): ModelRecord | undefined {
  const capabilities = model.capabilities ?? [];
  const input = positivePrice(model.price_in);
  const output = positivePrice(model.price_out);

  if (input === undefined || output === undefined) {
    return undefined;
  }

  const inputModalities = filterModalities([
    "text",
    ...(capabilities.includes("vision") ? ["image"] : []),
    ...(capabilities.includes("audio") ? ["audio"] : []),
  ]);

  return compactObject({
    id: model.model_id,
    name: model.model_id,
    open_weights: openWeights(model),
    features: compactObject({
      attachment: hasAttachmentSupport(inputModalities),
      reasoning:
        capabilities.includes("reasoning") ||
        (model.supported_reasoning_efforts?.length ?? 0) > 0,
      structured_output: capabilities.includes("json_mode") || undefined,
      tool_call: capabilities.includes("tool_use"),
    }),
    pricing: { input, output },
    limit: compactObject({
      context: integerGreaterThanZero(model.context_window),
    }),
    modalities: compactObject({
      input: inputModalities,
      output: filterModalities(["text"]),
    }),
  });
}

function buildSpecialistRecord(model: ApiModel): ModelRecord | undefined {
  const capabilities = model.capabilities ?? [];
  const modalities = capabilities
    .map((capability) => modalitiesByCapability[capability])
    .find((value) => value !== undefined);

  if (!modalities) {
    return undefined;
  }

  return compactObject({
    id: model.model_id,
    name: model.model_id,
    open_weights: openWeights(model),
    modalities: compactObject({
      input: filterModalities([
        ...modalities.input,
        ...(capabilities.includes("vision") ? ["image"] : []),
      ]),
      output: modalities.output,
    }),
  });
}

export const atlaraProvider: ProviderDefinition = {
  name: "atlara",
  outputDirectory: "data/providers/atlara/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://api.atlara.ai/v1/model-catalogue",
      {
        schema: responseSchema,
        label: "Atlara API error",
      },
    );

    progress?.tick(
      `api.atlara.ai/v1/model-catalogue (${response.data.length})`,
      true,
    );

    return response.data
      .filter((model) => model.deprecated !== true)
      .flatMap(
        (model) =>
          (model.capabilities?.includes("chat")
            ? buildChatRecord(model)
            : buildSpecialistRecord(model)) ?? [],
      );
  },
};
