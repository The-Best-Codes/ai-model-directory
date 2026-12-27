import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import type { ModelRecord } from "../schema.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const fastAliasPattern =
  /<code>([^<]+)<\/code> and the fast-mode alias <code>([^<]+)<\/code>/;

const modalitySchema = z.object({
  type: z.string(),
  supported_inputs: z
    .object({ max_context_length: z.object({ value: z.number() }).nullish() })
    .nullish(),
  max_length: z.object({ value: z.number() }).nullish(),
  supported_parameters: z.record(z.string(), z.unknown()).nullish(),
  pricing: z.array(
    z.object({ type: z.string(), unit: z.string(), cost_usd: z.string() }),
  ),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  created: z.number().nullish(),
  input_modalities: z.array(modalitySchema),
  output_modalities: z.array(modalitySchema),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;
type ApiModality = z.infer<typeof modalitySchema>;

function tokenPrice(
  modality: ApiModality | undefined,
  type: string,
): number | undefined {
  return pricePerMillion(
    modality?.pricing.find(
      (price) => price.type === type && price.unit === "token",
    )?.cost_usd,
  );
}

function toModel(model: ApiModel): ModelRecord {
  const input = filterModalities(
    model.input_modalities.map((entry) => entry.type),
  );
  const output = filterModalities(
    model.output_modalities.map((entry) => entry.type),
  );
  const textInput = model.input_modalities.find(
    (entry) => entry.type === "text",
  );
  const textOutput = model.output_modalities.find(
    (entry) => entry.type === "text",
  );
  const parameters = textOutput?.supported_parameters ?? {};

  return compactObject({
    id: model.id,
    name: model.name ?? model.id,
    release_date: timestampFromUnixSeconds(model.created),
    open_weights: model.hugging_face_id ? true : undefined,
    features: compactObject({
      attachment: hasAttachmentSupport(input),
      tool_call: "tools" in parameters || undefined,
      temperature: "temperature" in parameters || undefined,
    }),
    pricing: compactObject({
      input: tokenPrice(textInput, "prompt"),
      output: tokenPrice(textOutput, "completion"),
    }),
    limit: compactObject({
      context: integerGreaterThanZero(
        textInput?.supported_inputs?.max_context_length?.value,
      ),
      output: integerGreaterThanZero(textOutput?.max_length?.value),
    }),
    modalities: compactObject({ input, output }),
  });
}

function toFastAlias(
  models: readonly ModelRecord[],
  docsHtml: string,
): ModelRecord {
  const [, baseId, aliasId] = docsHtml.match(fastAliasPattern) ?? [];
  const base = models.find((model) => model.id === baseId);

  if (!base || !aliasId) {
    throw new Error("SAGG docs error: fast-mode alias not found");
  }

  return { ...base, id: aliasId, name: aliasId };
}

export const saggProvider: ProviderDefinition = {
  name: "sagg",
  outputDirectory: "data/providers/sagg/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const response = await fetchJson("https://api.privatedeskai.com/models", {
      schema: responseSchema,
      label: "SAGG models error",
    });

    progress?.tick(
      `api.privatedeskai.com/models (${response.data.length})`,
      true,
    );

    const docsHtml = await fetchText("https://api.privatedeskai.com/docs", {
      label: "SAGG docs error",
    });

    progress?.tick("api.privatedeskai.com/docs", true);

    const models = response.data.map(toModel);

    return [...models, toFastAlias(models, docsHtml)];
  },
};
