import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
} from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  model_type: z.string().nullish(),
  status: z.string().nullish(),
  retires_at: z.string().nullish(),
  hugging_face_id: z.string().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  capabilities: z
    .object({
      tools: z.boolean().nullish(),
      json_schema: z.boolean().nullish(),
    })
    .nullish(),
  supported_sampling_parameters: z.array(z.string()).nullish(),
  reasoning: z.object({ supported: z.boolean().nullish() }).nullish(),
  pricing: z.object({
    prompt: z.string().nullish(),
    completion: z.string().nullish(),
    input_cache_read: z.string().nullish(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type ApiModel = z.infer<typeof apiModelSchema>;

function isRetired(model: ApiModel): boolean {
  return (
    model.status === "retired" ||
    (!!model.retires_at &&
      Date.parse(`${model.retires_at}T23:59:59Z`) < Date.now())
  );
}

function parseReleaseDates(html: string): Map<string, string> {
  const releaseDates = new Map<string, string>();

  for (const entry of html.split('\\"apiModelName\\":\\"').slice(1)) {
    const id = entry.slice(0, entry.indexOf('\\"'));
    const released = entry.match(
      /\\"released\\":\\"(\d{4}-\d{2}-\d{2})\\"/,
    )?.[1];
    const timestamp = timestampFromDateInput(released);

    if (timestamp) {
      releaseDates.set(id, timestamp);
    }
  }

  if (releaseDates.size === 0) {
    throw new Error("Entrim pricing page contained no release dates");
  }

  return releaseDates;
}

function modalities(
  values: readonly string[] | null | undefined,
): ReturnType<typeof filterModalities> {
  return filterModalities(
    values?.map((value) => (value === "pdf" ? "file" : value)),
  );
}

export const entrimProvider: ProviderDefinition = {
  name: "entrim",
  outputDirectory: "data/providers/entrim/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const [response, pricingPage] = await Promise.all([
      fetchJson("https://api.entrim.ai/v1/models", {
        schema: responseSchema,
        label: "Entrim API error",
      }),
      fetchText("https://entrim.ai/pricing/", {
        label: "Entrim pricing page error",
      }),
    ]);

    progress?.tick(`api.entrim.ai/v1/models (${response.data.length})`, true);

    const releaseDates = parseReleaseDates(pricingPage);

    progress?.tick(`entrim.ai/pricing (${releaseDates.size})`, true);

    return response.data
      .filter((model) => !isRetired(model))
      .map((model) => {
        const isEmbedding = model.model_type === "embedding";

        return compactObject({
          id: model.id,
          name: model.name ?? model.id,
          release_date: releaseDates.get(model.id),
          open_weights: model.hugging_face_id ? true : undefined,
          features: compactObject({
            attachment: hasAttachmentSource(model.input_modalities),
            reasoning: model.reasoning?.supported ?? undefined,
            tool_call: model.capabilities?.tools ?? undefined,
            structured_output: model.capabilities?.json_schema ?? undefined,
            temperature: model.supported_sampling_parameters?.length
              ? model.supported_sampling_parameters.includes("temperature")
              : undefined,
          }),
          pricing: compactObject({
            input: pricePerMillion(model.pricing.prompt),
            output: isEmbedding
              ? undefined
              : pricePerMillion(model.pricing.completion),
            cache_read: isEmbedding
              ? undefined
              : pricePerMillion(model.pricing.input_cache_read),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(model.max_input_tokens),
            output: integerGreaterThanZero(model.max_output_tokens),
          }),
          modalities: compactObject({
            input: modalities(model.input_modalities),
            output: modalities(model.output_modalities),
          }),
        });
      });
  },
};
