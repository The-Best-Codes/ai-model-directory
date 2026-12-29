import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const excludedNamespaces = ["abliteration/", "sao10k/"];

const tierSchema = z.object({
  context_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  price: z
    .object({
      prompt_micros_per_mtok: z.number().nullish(),
      cached_prompt_micros_per_mtok: z.number().nullish(),
      cache_write_prompt_micros_per_mtok: z.number().nullish(),
      completion_micros_per_mtok: z.number().nullish(),
    })
    .nullish(),
});

const apiModelSchema = z.object({
  id: z.string(),
  type: z.string().nullish(),
  label: z.string().nullish(),
  open_weights: z.boolean().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  reasoning_efforts: z.array(z.string()).nullish(),
  always_reasons: z.boolean().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  tiers: z.array(tierSchema).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function dollarsPerMillion(
  micros: number | null | undefined,
): number | undefined {
  if (micros === null || micros === undefined || micros < 0) {
    return undefined;
  }

  return new Decimal(micros).div(1_000_000).toNumber();
}

export const morseProvider: ProviderDefinition = {
  name: "morse",
  outputDirectory: "data/providers/morse/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(
      "https://inference.trymorse.ai/v1/models",
      {
        schema: responseSchema,
        label: "Morse API error",
      },
    );

    progress?.tick(
      `inference.trymorse.ai/v1/models (${response.data.length})`,
      true,
    );

    return response.data
      .filter((model) => model.type === "chat")
      .filter(
        (model) =>
          !excludedNamespaces.some((prefix) => model.id.startsWith(prefix)),
      )
      .map((model) => {
        const tier = model.tiers?.[0];
        const inputModalities = model.input_modalities ?? ["text"];
        const parameters = model.supported_parameters ?? undefined;

        return compactObject({
          id: model.id,
          name: model.label ?? model.id,
          open_weights: model.open_weights ?? undefined,
          features: compactObject({
            attachment: hasAttachmentSource(inputModalities),
            reasoning:
              model.always_reasons ??
              (model.reasoning_efforts
                ? model.reasoning_efforts.length > 0
                : undefined),
            structured_output:
              parameters &&
              hasAnyString(parameters, "structured_outputs", "response_format"),
            temperature: parameters?.includes("temperature"),
            tool_call: parameters?.includes("tools"),
          }),
          pricing: compactObject({
            input: dollarsPerMillion(tier?.price?.prompt_micros_per_mtok),
            output: dollarsPerMillion(tier?.price?.completion_micros_per_mtok),
            cache_read: dollarsPerMillion(
              tier?.price?.cached_prompt_micros_per_mtok,
            ),
            cache_write: dollarsPerMillion(
              tier?.price?.cache_write_prompt_micros_per_mtok,
            ),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(tier?.context_tokens),
            output: integerGreaterThanZero(tier?.max_output_tokens),
          }),
          modalities: compactObject({
            input: filterModalities(inputModalities),
            output: filterModalities(["text"]),
          }),
        });
      });
  },
};
