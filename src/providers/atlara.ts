import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, nonNegativeNumber } from "../lib/model.ts";
import { filterModalities, hasAttachmentSupport } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

// Atlara's public catalogue (no key needed) lists every model the API serves,
// including image, audio and embedding models. Prices are USD per 1M tokens.
const apiModelSchema = z.object({
  model_id: z.string(),
  type: z.string().nullish(),
  capabilities: z.array(z.string()).nullish(),
  context_window: z.number().nullish(),
  deprecated: z.boolean().nullish(),
  price_in_hosted: z.number().nullish(),
  price_out_hosted: z.number().nullish(),
  supported_reasoning_efforts: z.array(z.string()).nullish(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

function positivePrice(value: number | null | undefined): number | undefined {
  const price = nonNegativeNumber(value);

  return price !== undefined && price > 0 ? price : undefined;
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
      .filter((model) => (model.capabilities ?? []).includes("chat"))
      .filter(
        (model) =>
          positivePrice(model.price_in_hosted) !== undefined &&
          positivePrice(model.price_out_hosted) !== undefined,
      )
      .map((model) => {
        const capabilities = model.capabilities ?? [];
        const inputModalities = filterModalities(
          capabilities.includes("vision") ? ["text", "image"] : ["text"],
        );

        return compactObject({
          id: model.model_id,
          name: model.model_id,
          open_weights:
            model.type === "open"
              ? true
              : model.type === "prop"
                ? false
                : undefined,
          features: compactObject({
            attachment: hasAttachmentSupport(inputModalities),
            reasoning:
              capabilities.includes("reasoning") ||
              (model.supported_reasoning_efforts?.length ?? 0) > 0,
            // Only a json_mode tag is evidence; its absence is not.
            structured_output: capabilities.includes("json_mode") || undefined,
            tool_call: capabilities.includes("tool_use"),
          }),
          pricing: compactObject({
            input: positivePrice(model.price_in_hosted),
            output: positivePrice(model.price_out_hosted),
          }),
          limit: compactObject({
            context: integerGreaterThanZero(model.context_window),
          }),
          modalities: compactObject({
            input: inputModalities,
            output: filterModalities(["text"]),
          }),
        });
      });
  },
};
