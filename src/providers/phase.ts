import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import type { ModelModality } from "../schema.ts";
import { hasAnyString } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const microDollarsPerDollar = new Decimal(1_000_000);

const apiModelSchema = z.object({
  id: z.string(),
  phase: z.object({
    input_per_m: z.number(),
    output_per_m: z.number(),
    kind: z.string(),
    pricing: z.string(),
    context_window: z.number().nullish(),
    max_output: z.number().nullish(),
    display_name: z.string().nullish(),
    capabilities: z.array(z.string()).nullish(),
    tags: z.array(z.string()).nullish(),
    routes: z.unknown().optional(),
  }),
});

const responseSchema = z.object({ data: z.array(apiModelSchema) });

type ApiModel = z.infer<typeof apiModelSchema>;

function dollarsPerMillion(microDollars: number) {
  return microDollars > 0
    ? new Decimal(microDollars).div(microDollarsPerDollar).toNumber()
    : undefined;
}

function modalitiesFor(model: ApiModel) {
  const capabilities = model.phase.capabilities;

  switch (model.phase.kind) {
    case "chat":
      return {
        input: [
          "text",
          ...(hasAnyString(capabilities, "vision") ? (["image"] as const) : []),
        ] as ModelModality[],
        output: ["text" as const],
      };
    case "embeddings":
      return { input: ["text" as const] };
    case "image":
      return { input: ["text" as const], output: ["image" as const] };
    case "image_edit":
      return {
        input: ["text", "image"] as ModelModality[],
        output: ["image" as const],
      };
    case "video":
      return { input: ["text" as const], output: ["video" as const] };
    case "asr":
      return { input: ["audio" as const], output: ["text" as const] };
    case "tts":
      return { input: ["text" as const], output: ["audio" as const] };
    default:
      return undefined;
  }
}

export const phaseProvider: ProviderDefinition = {
  name: "phase",
  outputDirectory: "data/providers/phase/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson("https://router.phase.xyz/v1/models", {
      schema: responseSchema,
      label: "Phase Router API error",
    });

    const models = response.data.filter(
      (model) => model.phase.routes === undefined,
    );

    progress?.tick(`router.phase.xyz/v1/models (${models.length})`, true);

    return models.map((model) => {
      const details = model.phase;
      const capabilities = details.capabilities;
      const tokenPriced = details.pricing === "tokens";

      return compactObject({
        id: model.id,
        name: details.display_name ?? model.id,
        features:
          details.kind === "chat"
            ? {
                attachment: hasAnyString(capabilities, "vision"),
                reasoning: hasAnyString(details.tags, "reasoning"),
                tool_call: hasAnyString(capabilities, "tools"),
                structured_output: hasAnyString(capabilities, "json_mode"),
              }
            : undefined,
        pricing: tokenPriced
          ? compactObject({
              input: dollarsPerMillion(details.input_per_m),
              output: dollarsPerMillion(details.output_per_m),
            })
          : undefined,
        limit: compactObject({
          context: integerGreaterThanZero(details.context_window),
          output: integerGreaterThanZero(details.max_output),
        }),
        modalities: modalitiesFor(model),
      });
    });
  },
};
