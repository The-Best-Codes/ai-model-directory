import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromDateInput,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAttachmentSupport,
  hasAnyString,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const responseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        created: z.number().nullish(),
        display_name: z.string().nullish(),
        knowledge_cutoff: z.string().nullish(),
        license: z.string().nullish(),
        primary_operation: z.string().nullish(),
        operations: z
          .array(
            z.object({
              operation: z.string(),
              limits: z
                .object({
                  context_window: z.number().nullish(),
                  max_output_tokens: z.number().nullish(),
                })
                .nullish(),
              parameters: z
                .record(
                  z.string(),
                  z.object({ "x-support": z.string().nullish() }).nullish(),
                )
                .nullish(),
            }),
          )
          .nullish(),
        architecture: z.object({
          input_modalities: z.array(z.string()).nullish(),
          output_modalities: z.array(z.string()).nullish(),
        }),
        pricing: z.object({
          meters: z.array(
            z.object({
              meter: z.string(),
              unit: z.string(),
              price: z.union([z.string(), z.number()]).nullish(),
              conditions: z.record(z.string(), z.unknown()).nullish(),
            }),
          ),
        }),
      }),
    )
    .min(1),
});

const outputModalityAliases = new Map([
  ["speech", "audio"],
  ["transcription", "text"],
]);

type NagaModel = z.infer<typeof responseSchema>["data"][number];

function tokenPrice(model: NagaModel, ...meters: string[]) {
  for (const meter of meters) {
    const entry = model.pricing.meters.find(
      (price) =>
        price.meter === meter &&
        price.unit === "token" &&
        Object.keys(price.conditions ?? {}).length === 0,
    );

    if (entry) {
      return pricePerMillion(entry.price);
    }
  }

  return undefined;
}

function primaryOperation(model: NagaModel) {
  const operations = model.operations ?? [];

  return (
    operations.find(
      (operation) => operation.operation === model.primary_operation,
    ) ?? operations[0]
  );
}

export const nagaProvider: ProviderDefinition = {
  name: "naga",
  outputDirectory: "data/providers/naga/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const response = await fetchJson("https://api.naga.ac/v1/models", {
      schema: responseSchema,
      label: "naga models API error",
    });
    progress?.tick(
      `https://api.naga.ac/v1/models (${response.data.length})`,
      true,
    );
    return response.data.map((model) => {
      const input = filterModalities(model.architecture.input_modalities);
      const output = filterModalities(
        model.architecture.output_modalities?.map(
          (modality) => outputModalityAliases.get(modality) ?? modality,
        ),
      );
      const operation = primaryOperation(model);
      const parameters = operation?.parameters
        ? Object.entries(operation.parameters)
            .filter(([, value]) => value?.["x-support"] !== "none")
            .map(([key]) => key)
        : undefined;
      const audioOnlyOutput = output?.length === 1 && output.includes("audio");
      const imageOnlyOutput = output?.length === 1 && output.includes("image");
      const outputPrice = imageOnlyOutput
        ? tokenPrice(model, "output_image_token", "output_token")
        : tokenPrice(model, "output_token");
      return compactObject({
        id: model.id,
        name: model.display_name ?? undefined,
        knowledge_cutoff: timestampFromDateInput(model.knowledge_cutoff),
        release_date: timestampFromUnixSeconds(model.created),
        open_weights: model.license ? true : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(operation?.limits?.context_window),
          output: integerGreaterThanZero(operation?.limits?.max_output_tokens),
        }),
        modalities: compactObject({ input, output }),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: parameters
            ? hasAnyString(parameters, "reasoning_effort")
            : undefined,
          tool_call: parameters
            ? hasAnyString(
                parameters,
                "tools",
                "tool_choice",
                "parallel_tool_calls",
              )
            : undefined,
          structured_output:
            parameters && input?.includes("text") && output?.includes("text")
              ? hasAnyString(parameters, "response_format")
              : undefined,
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: compactObject({
          input: tokenPrice(model, "input_text_token", "input_token", "token"),
          output: audioOnlyOutput ? undefined : outputPrice,
          output_audio: audioOnlyOutput ? outputPrice : undefined,
          reasoning: tokenPrice(model, "output_reasoning_token"),
          cache_read: tokenPrice(model, "cached_input_token"),
          cache_write: tokenPrice(model, "cache_write_input_token"),
          input_audio: tokenPrice(model, "input_audio_token"),
        }),
      });
    });
  },
};
