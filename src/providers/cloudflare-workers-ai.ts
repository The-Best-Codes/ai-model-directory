import * as cheerio from "cheerio";
import { z } from "zod";

import { mapWithConcurrency } from "../lib/async.ts";
import { documentationTimestamp, parseScaledNumber } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { integerGreaterThanZero } from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const contentUrl =
  "https://raw.githubusercontent.com/cloudflare/cloudflare-docs/production/src/content";

const huggingFaceModelPattern = /^https:\/\/huggingface\.co\/[^/]+\/[^/]+/;

const hostedModelSchema = z.object({
  name: z.string(),
  task: z.object({ name: z.string() }),
  properties: z.array(
    z.object({ property_id: z.string(), value: z.unknown() }),
  ),
  schema: z.object({ input: z.unknown() }).nullish(),
  deprecated: z.boolean().nullish(),
});

const hostedPricesSchema = z.array(
  z.object({ unit: z.string(), price: z.number(), currency: z.string() }),
);

const thirdPartyModelSchema = z.object({
  model_id: z.string(),
  name: z.string(),
  task: z.string(),
  tags: z.array(z.string()).nullish(),
  context_length: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  external_info: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  examples: z.array(z.object({ input: z.unknown() })).nullish(),
  schema: z.object({ input: z.unknown() }).nullish(),
  pricing: z.record(z.string(), z.unknown()),
});

type HostedModel = z.infer<typeof hostedModelSchema>;
type ThirdPartyModel = z.infer<typeof thirdPartyModelSchema>;
type Pricing = NonNullable<ModelRecord["pricing"]>;

const hostedPriceUnits: Record<string, keyof Pricing | undefined> = {
  "per M input tokens": "input",
  "per M output tokens": "output",
  "per M cached input tokens": "cache_read",
};

const thirdPartyPriceLabels: Record<keyof Pricing, RegExp> = {
  input: /^(?:input(?: text)? tokens|input <=?\d+k|short-context input)$/,
  output: /^(?:output(?: text)? tokens|output <=?\d+k|short-context output)$/,
  cache_read:
    /^(?:cached input tokens|cached input <=?\d+k|short-context cached input)$/,
  cache_write: /^(?:cache creation tokens|short-context cache write)$/,
  input_audio: /^input audio tokens$/,
  output_audio: /^output audio tokens$/,
  reasoning: /^reasoning tokens$/,
};

const taskOutputs: Record<string, ModelModality[] | undefined> = {
  "Text Generation": ["text"],
  "Image-to-Text": ["text"],
  "Automatic Speech Recognition": ["text"],
  Translation: ["text"],
  "Text-to-Speech": ["audio"],
  "Music Generation": ["audio"],
  "Text-to-Image": ["image"],
  "Image-to-Image": ["image"],
  "Text-to-Video": ["video"],
  "Image-to-Video": ["video"],
  "video-to-video": ["video"],
};

const taskInputs: Record<string, ModelModality[] | undefined> = {
  "Automatic Speech Recognition": ["audio"],
  "Dumb Pipe": ["audio"],
  "Image Classification": ["image"],
  "Image-to-Text": ["text", "image"],
  "Image-to-Image": ["image"],
  "Image-to-Document": ["image"],
  "Image-to-Video": ["image"],
  "video-to-video": ["video"],
  "Multimodal Embeddings": ["text", "image", "audio", "video"],
  websocket: [],
};

const modalityWords: [RegExp, ModelModality][] = [
  [/\b(?:text|prompt)\b/i, "text"],
  [/\bimages?\b/i, "image"],
  [/\baudio\b/i, "audio"],
  [/\bvideos?\b/i, "video"],
  [/\bPDF\b/i, "file"],
];

const modalityProperties: [RegExp, ModelModality][] = [
  [/^(?:prompt|text)$/, "text"],
  [
    /^(?:(?:input|person|reference|start)_)?images?(?:_(?:input|prompt|style_references|ur[il]s?))?$/,
    "image",
  ],
  [/^(?:first_frame(?:_image)?|keyframes|references)$/, "image"],
  [/^(?:(?:input|reference|start)_)?videos?(?:_ur[il])?$/, "video"],
  [/^(?:(?:input|reference)_)?audios?(?:_ur[il])?$/, "audio"],
];

function matchingModalities(
  value: string,
  patterns: [RegExp, ModelModality][],
): ModelModality[] {
  return patterns.flatMap(([pattern, modality]) =>
    pattern.test(value) ? [modality] : [],
  );
}

function schemaProperties(schema: unknown): Set<string> {
  const names = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;

    for (const [key, entry] of Object.entries(value)) {
      if (key === "properties" && typeof entry === "object" && entry) {
        for (const [name, property] of Object.entries(
          entry as Record<string, { type?: unknown } | null>,
        )) {
          if (property?.type !== "boolean") names.add(name);
        }
      }
      visit(entry);
    }
  };

  visit(schema);
  return names;
}

function schemaModalities(properties: Set<string>): ModelModality[] {
  if (properties.has("messages")) return [];

  return [...properties].flatMap((name) =>
    matchingModalities(name, modalityProperties),
  );
}

function structuredOutput(schema: unknown): true | undefined {
  const text = JSON.stringify(schema ?? null);

  return /"response_format"/.test(text) && /json_schema|json_object/.test(text)
    ? true
    : undefined;
}

function hasAttachment(input: ModelModality[] | undefined): true | undefined {
  return input?.some((modality) => modality !== "text") || undefined;
}

function hostedRecord(model: HostedModel): ModelRecord {
  const properties = new Map(
    model.properties.map(({ property_id, value }) => [property_id, value]),
  );
  const enabled = (property: string) =>
    properties.get(property) === "true" || undefined;
  const integer = (property: string) =>
    integerGreaterThanZero(Number(properties.get(property)));
  const pricing: Pricing = {};

  for (const entry of hostedPricesSchema.parse(properties.get("price") ?? [])) {
    const field = hostedPriceUnits[entry.unit];

    if (field && entry.currency === "USD") pricing[field] = entry.price;
  }

  const task = model.task.name;
  const parameters = schemaProperties(model.schema?.input);
  const input: ModelModality[] = [
    ...(taskInputs[task] ?? ["text" as const]),
    ...(enabled("vision") ? (["image"] as const) : []),
    ...schemaModalities(parameters),
  ];

  return compactObject({
    id: model.name,
    name: model.name.split("/").at(-1),
    open_weights:
      properties.has("hugging_face_id") ||
      huggingFaceModelPattern.test(String(properties.get("info"))) ||
      undefined,
    features: compactObject({
      attachment: hasAttachment(input),
      reasoning: enabled("reasoning"),
      tool_call: enabled("function_calling"),
      structured_output: structuredOutput(model.schema?.input),
      temperature: parameters.has("temperature") || undefined,
    }),
    limit: compactObject({
      context: integer("context_window"),
      input: integer("max_input_tokens"),
    }),
    pricing,
    modalities: compactObject({ input, output: taskOutputs[task] }),
  });
}

function thirdPartyPricing(prices: Record<string, unknown>): Pricing {
  const rates = Object.entries(prices).map(([label, price]) => ({
    label: label
      .replace(/ \(per 1M\)$/, "")
      .replaceAll("_", " ")
      .toLowerCase(),
    price,
  }));

  return Object.fromEntries(
    Object.entries(thirdPartyPriceLabels).flatMap(([field, pattern]) => {
      const price = rates.find(({ label }) => pattern.test(label))?.price;

      return typeof price === "number" ? [[field, price]] : [];
    }),
  );
}

function thirdPartyReasoning(
  tags: string[],
  metadata: [string, string][],
): boolean | undefined {
  const values = metadata
    .filter(([key]) =>
      /^(?:reasoning|reasoning effort|(?:adaptive |extended )?thinking|(?:default )?thinking levels?)$/i.test(
        key,
      ),
    )
    .map(([, value]) => value);

  if (tags.includes("Reasoning") || values.some((value) => value !== "No")) {
    return true;
  }

  return values.length > 0 ? false : undefined;
}

function thirdPartyInput(
  model: ThirdPartyModel,
  metadata: [string, string][],
  parameters: Set<string>,
  pricing: Pricing,
): ModelModality[] | undefined {
  const tags = model.tags ?? [];
  const documented = metadata.flatMap(([key, value]) =>
    /^(?:input(?: modalities| types)?|vision)$/i.test(key)
      ? matchingModalities(value, modalityWords)
      : [],
  );
  const fromSchema = schemaModalities(parameters);
  const input = new Set<ModelModality>([
    ...(taskInputs[model.task] ??
      (/^Text-to-(?:Image|Video)$/.test(model.task) && fromSchema.length > 0
        ? []
        : ["text" as const])),
    ...documented,
    ...(documented.length > 0
      ? fromSchema.filter((modality) => modality === "text")
      : fromSchema),
  ]);

  if (tags.includes("Vision")) input.add("image");
  if (pricing.input_audio !== undefined) input.add("audio");

  if (model.task === "Text Generation") {
    const examples = JSON.stringify(model.examples ?? []);

    if (examples.includes('"image_url"')) input.add("image");
    if (examples.includes('"video_url"')) input.add("video");
    if (input.size === 1 && tags.includes("Multimodal")) return undefined;
  }

  return input.size > 0 ? [...input] : undefined;
}

function thirdPartyRecord(model: ThirdPartyModel): ModelRecord {
  const tags = model.tags ?? [];
  const metadata = Object.entries(model.metadata ?? {}).map(
    ([key, value]): [string, string] => [key, String(value)],
  );
  const documented = (pattern: RegExp) =>
    metadata.find(([key]) => pattern.test(key))?.[1];
  const parameters = schemaProperties(model.schema?.input);
  const pricing = thirdPartyPricing(model.pricing);
  const input = thirdPartyInput(model, metadata, parameters, pricing);
  const taskOutput = taskOutputs[model.task];
  const textOutputPriced = Object.keys(model.pricing).some((label) =>
    /^output[ _]text[ _]tokens/i.test(label),
  );
  const context =
    integerGreaterThanZero(model.context_length) ??
    parseScaledNumber(documented(/^context window$/i) ?? "");
  const output =
    integerGreaterThanZero(model.max_output_tokens) ??
    parseScaledNumber(documented(/^max output tokens$/i) ?? "");

  return compactObject({
    id: model.model_id,
    name: model.name,
    knowledge_cutoff: documentationTimestamp(documented(/^knowledge cutoff$/i)),
    open_weights:
      huggingFaceModelPattern.test(model.external_info ?? "") || undefined,
    features: compactObject({
      attachment:
        hasAttachment(input) ??
        (input ? undefined : tags.includes("Multimodal") || undefined),
      reasoning: thirdPartyReasoning(tags, metadata),
      tool_call:
        parameters.has("tools") ||
        ["Function Calling", "Tool Calling", "Tool Use"].some((tag) =>
          tags.includes(tag),
        ) ||
        undefined,
      structured_output: structuredOutput(model.schema?.input),
      temperature: parameters.has("temperature") || undefined,
    }),
    limit: compactObject({
      context,
      output: output === context ? undefined : output,
    }),
    pricing,
    modalities: compactObject({
      input,
      output:
        taskOutput && !taskOutput.includes("text") && textOutputPriced
          ? [...taskOutput, "text" as const]
          : taskOutput,
    }),
  });
}

export const cloudflareWorkersAiProvider: ProviderDefinition = {
  name: "cloudflare-workers-ai",
  outputDirectory: "data/providers/cloudflare-workers-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);
    const html = await fetchText(
      "https://developers.cloudflare.com/ai/models/",
      { label: "Cloudflare catalog error" },
    );
    const $ = cheerio.load(html);
    const ids = $("[data-models-cell]")
      .toArray()
      .map((cell) => $(cell).attr("data-model-id") ?? "");
    const advertised = $("[data-models]")
      .text()
      .match(/We found (\d+) models/)?.[1];
    if (!ids.length || (advertised && ids.length !== Number(advertised)))
      throw new Error("Cloudflare catalog is empty or incomplete");
    if (ids.some((id) => !/^(?:@cf\/)?[\w.-]+\/[\w.-]+$/.test(id)))
      throw new Error("Cloudflare catalog has an invalid model entry");
    progress?.tick(`Cloudflare AI catalog (${ids.length})`, true);
    progress?.beginPhase("fetching", ids.length);
    const records = await mapWithConcurrency(ids, 6, async (id) => {
      const label = `Cloudflare model definition error (${id})`;

      if (id.startsWith("@cf/")) {
        const model = await fetchJson(
          `${contentUrl}/workers-ai-models/${id.split("/").at(-1)}.json`,
          { schema: hostedModelSchema, label },
        );

        progress?.tick(id, true);
        return model.deprecated ? undefined : hostedRecord(model);
      }

      const model = await fetchJson(
        `${contentUrl}/catalog-models/${id.replace("/", "-")}.json`,
        { schema: thirdPartyModelSchema, label },
      );

      progress?.tick(id, true);
      return thirdPartyRecord(model);
    });

    return records.filter((record) => record !== undefined);
  },
};
