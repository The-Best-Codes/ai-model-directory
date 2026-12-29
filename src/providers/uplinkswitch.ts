import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  nonNegativeNumber,
  timestampFromDateInput,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSupport,
} from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const placeholderOutputShare = 0.9;
const fullDatePattern = /^\d{4}-\d{2}-\d{2}$/;

const catalogModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  type: z.string(),
  pricing: z.object({
    unit: z.string(),
    input: z.number().nullish(),
    output: z.number().nullish(),
    cache_read: z.number().nullish(),
  }),
  context_window: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  file_input: z.string().nullish(),
  release_date: z.string().nullish(),
  supported_parameters: z.array(z.string()).nullish(),
});

const catalogSchema = z.object({
  data: z.array(catalogModelSchema).min(1),
  auto_router: z
    .object({
      id: z.string(),
      profiles: z.record(z.string(), z.object({ id: z.string() })),
    })
    .nullish(),
});

const mediaModelSchema = z.object({
  id: z.string(),
  display_name: z.string().nullish(),
  kind: z.string(),
  endpoints: z.array(z.string()),
  params: z.record(z.string(), z.unknown()),
});

const mediaCatalogSchema = z.object({
  data: z.array(mediaModelSchema).min(1),
});

type CatalogModel = z.infer<typeof catalogModelSchema>;
type MediaModel = z.infer<typeof mediaModelSchema>;

const mediaInputPatterns: [ModelModality, RegExp][] = [
  ["text", /^(prompt|text)$/],
  ["image", /image_url|mask_url/],
  ["audio", /audio_url|upload_url/],
  ["video", /video_url/],
];

function buildModalities(model: CatalogModel): ModelRecord["modalities"] {
  if (model.type === "transcription") {
    return { input: ["audio"], output: ["text"] };
  }

  const input = filterModalities(model.input_modalities);

  if (model.file_input === "native") {
    input?.push("file");
  }

  return compactObject<NonNullable<ModelRecord["modalities"]>>({
    input,
    output: model.type === "chat" ? ["text"] : undefined,
  });
}

function buildPricing({ type, pricing }: CatalogModel): ModelRecord["pricing"] {
  if (pricing.unit !== "usd_per_million_tokens") {
    return undefined;
  }

  const input = nonNegativeNumber(pricing.input);

  return type === "chat"
    ? compactObject({
        input,
        output: nonNegativeNumber(pricing.output),
        cache_read: nonNegativeNumber(pricing.cache_read),
      })
    : compactObject({ input });
}

function buildLimit(model: CatalogModel): ModelRecord["limit"] {
  const context = integerGreaterThanZero(model.context_window);
  const output = integerGreaterThanZero(model.max_output_tokens);
  const isPlaceholder =
    context !== undefined &&
    output !== undefined &&
    new Decimal(context).mul(placeholderOutputShare).lte(output);

  return compactObject({
    context,
    output: isPlaceholder ? undefined : output,
  });
}

function buildCatalogRecord(model: CatalogModel): ModelRecord {
  const parameters = model.supported_parameters;
  const modalities = buildModalities(model);

  return compactObject({
    id: model.id,
    name: model.display_name || model.id,
    release_date:
      model.release_date && fullDatePattern.test(model.release_date)
        ? timestampFromDateInput(model.release_date)
        : undefined,
    features: compactObject({
      attachment:
        model.type === "chat"
          ? hasAttachmentSupport(modalities?.input)
          : undefined,
      reasoning: hasAnyString(parameters, "reasoning") || undefined,
      tool_call: hasAnyString(parameters, "tools", "tool_choice") || undefined,
      structured_output:
        hasAnyString(parameters, "structured_outputs", "response_format") ||
        undefined,
      temperature: hasAnyString(parameters, "temperature") || undefined,
    }),
    pricing: buildPricing(model),
    limit: buildLimit(model),
    modalities,
  });
}

function mediaOutput({
  kind,
  endpoints,
}: MediaModel): ModelModality[] | undefined {
  if (endpoints.includes("/v1/images/generations")) {
    return ["image"];
  }

  if (endpoints.includes("/v1/audio/speech")) {
    return ["audio"];
  }

  return kind === "video" ? ["video"] : undefined;
}

function buildMediaRecord(model: MediaModel): ModelRecord {
  const parameters = Object.keys(model.params);
  const input = mediaInputPatterns
    .filter(([, pattern]) => parameters.some((name) => pattern.test(name)))
    .map(([modality]) => modality);

  return {
    id: model.id,
    name: model.display_name || model.id,
    modalities: compactObject({
      input: input.length > 0 ? input : undefined,
      output: mediaOutput(model),
    }),
  };
}

export const uplinkswitchProvider: ProviderDefinition = {
  name: "uplinkswitch",
  outputDirectory: "data/providers/uplinkswitch/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const catalog = await fetchJson("https://api.uplinkswitch.com/v1/catalog", {
      schema: catalogSchema,
      label: "UplinkSwitch catalog API error",
    });

    progress?.tick(
      `api.uplinkswitch.com/v1/catalog (${catalog.data.length})`,
      true,
    );

    const media = await fetchJson(
      "https://api.uplinkswitch.com/v1/catalog/media",
      {
        schema: mediaCatalogSchema,
        label: "UplinkSwitch media catalog API error",
      },
    );

    progress?.tick(
      `api.uplinkswitch.com/v1/catalog/media (${media.data.length})`,
      true,
    );

    const routers = catalog.auto_router
      ? [catalog.auto_router, ...Object.values(catalog.auto_router.profiles)]
      : [];

    return [
      ...catalog.data.map(buildCatalogRecord),
      ...routers.map(({ id }) => ({ id, name: id })),
      ...media.data.map(buildMediaRecord),
    ];
  },
};
