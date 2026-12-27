import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const modelsUrl =
  "https://api.impossibl.com/api/v1/models?output_modalities=all";

const pricingSchema = z.object({
  input_per_mtok_usd: z.number().optional(),
  output_per_mtok_usd: z.number().optional(),
  cached_input_per_mtok_usd: z.number().optional(),
  cache_write_per_mtok_usd: z.number().optional(),
  audio_input_per_mtok_usd: z.number().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  context_window: z.number().nullish(),
  released_at: z.string().nullish(),
  reasoning: z.object({}).passthrough().nullish(),
  supports_tools: z.boolean().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  output_modality: z.string().optional(),
  output_modalities: z.array(z.string()).optional(),
  input_modalities: z.array(z.string()).optional(),
  pricing: pricingSchema.optional(),
  top_provider: z
    .object({ max_completion_tokens: z.number().nullish() })
    .nullish(),
  video: z.object({ frame_images: z.array(z.string()).nullish() }).nullish(),
  realtime: z
    .object({
      max_output_tokens_per_response: z.number().nullish(),
      pricing: z
        .object({
          audio: z
            .object({ output_per_mtok_usd: z.number().nullish() })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

type ApiModel = z.infer<typeof apiModelSchema>;

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

function inputModalities(model: ApiModel) {
  const acceptsFrames = (model.video?.frame_images?.length ?? 0) > 0;

  return filterModalities([
    ...(model.input_modalities ?? []),
    ...(acceptsFrames ? ["image"] : []),
  ]);
}

function hasTextParameter(
  model: ApiModel,
  parameter: string,
): boolean | undefined {
  return model.output_modality === "text" && model.supported_parameters?.length
    ? hasAnyString(model.supported_parameters, parameter)
    : undefined;
}

function isBilledPerMediaUnit(model: ApiModel): boolean {
  return (
    model.output_modality !== "text" && model.pricing?.input_per_mtok_usd === 0
  );
}

export const impossiblProvider: ProviderDefinition = {
  name: "impossibl",
  outputDirectory: "data/providers/impossibl/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const response = await fetchJson(modelsUrl, {
      schema: responseSchema,
      label: "Impossibl API error",
    });

    progress?.tick(
      `api.impossibl.com/api/v1/models (${response.data.length})`,
      true,
    );

    return response.data.map((model) => {
      const input = inputModalities(model);
      const output = filterModalities(model.output_modalities);
      const billedPerMediaUnit = isBilledPerMediaUnit(model);
      const pricing = billedPerMediaUnit ? undefined : model.pricing;

      return compactObject({
        id: model.id,
        name: model.display_name,
        release_date: timestampFromDateInput(model.released_at),
        features: compactObject({
          attachment: hasAttachmentSupport(input),
          reasoning: model.reasoning ? true : undefined,
          tool_call: model.supports_tools ?? hasTextParameter(model, "tools"),
          structured_output: hasTextParameter(model, "structured_outputs"),
          temperature: hasTextParameter(model, "temperature"),
        }),
        pricing: compactObject({
          input: nonNegativeNumber(pricing?.input_per_mtok_usd),
          output: nonNegativeNumber(pricing?.output_per_mtok_usd),
          cache_read: nonNegativeNumber(pricing?.cached_input_per_mtok_usd),
          cache_write: nonNegativeNumber(pricing?.cache_write_per_mtok_usd),
          input_audio: nonNegativeNumber(pricing?.audio_input_per_mtok_usd),
          output_audio: nonNegativeNumber(
            model.realtime?.pricing?.audio?.output_per_mtok_usd,
          ),
        }),
        limit: compactObject({
          context: billedPerMediaUnit
            ? undefined
            : integerGreaterThanZero(model.context_window),
          output: integerGreaterThanZero(
            model.realtime?.max_output_tokens_per_response ??
              model.top_provider?.max_completion_tokens,
          ),
        }),
        modalities: compactObject({ input, output }),
      });
    });
  },
};
