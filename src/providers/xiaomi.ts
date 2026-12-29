import Decimal from "decimal.js";
import { z } from "zod";

import { plainMarkdown } from "../lib/docs.ts";
import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import {
  integerGreaterThanZero,
  pricePerMillion,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import {
  filterModalities,
  hasAnyString,
  hasAttachmentSource,
} from "./helpers.ts";
import type { ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

const siteUrl = "https://mimo.mi.com";

const pricingSchema = z.object({
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
});

const apiModelSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  created: z.number().optional(),
  context_length: z.number().optional(),
  max_output_length: z.number().optional(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
    })
    .optional(),
  pricing: z.union([pricingSchema, z.array(pricingSchema)]).optional(),
  supported_parameters: z.array(z.string()).optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

type DocumentedModel = { id: string; capabilities: string; limits: string };

function parseDocumentedModels(page: string): DocumentedModel[] {
  return [...page.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)].flatMap((table) => {
    let capabilities = "";
    let limits = "";

    return [...(table[1] ?? "").matchAll(/<tr>([\s\S]*?)<\/tr>/g)].flatMap(
      (row) => {
        const cells = (row[1] ?? "")
          .split("</td>")
          .map((cell) => plainMarkdown(cell.replace(/<[^>]*>/g, " ")));
        capabilities =
          cells.find((cell) => /Speech|Text Generation/.test(cell)) ??
          capabilities;
        limits = cells.find((cell) => /Context Window/.test(cell)) ?? limits;

        return limits
          ? [...(cells[0] ?? "").matchAll(/\bmimo-[\w.-]+/g)].map(([id]) => ({
              id,
              capabilities,
              limits,
            }))
          : [];
      },
    );
  });
}

function parseLimit(limits: string, label: string): number | undefined {
  const match = limits.match(new RegExp(`${label}:\\s*(\\d+)\\s*([KM])`, "i"));

  return match?.[1]
    ? new Decimal(match[1])
        .mul(match[2]?.toUpperCase() === "M" ? 1_048_576 : 1_024)
        .toNumber()
    : undefined;
}

function parseFreeModelIds(page: string): Set<string> {
  return new Set(
    [...page.matchAll(/^Free for a limited time:(.*)$/gm)].flatMap((line) =>
      [...(line[1] ?? "").matchAll(/`(mimo-[\w.-]+)`/g)].map(
        (match) => match[1] ?? "",
      ),
    ),
  );
}

function buildSpeechModel(
  model: DocumentedModel,
  freeModelIds: ReadonlySet<string>,
): ModelRecord {
  const recognizesSpeech = model.capabilities.includes("Speech Recognition");
  const clonesVoices = model.capabilities.includes("Timbre Cloning");

  return compactObject({
    id: model.id,
    name: model.id,
    pricing: freeModelIds.has(model.id) ? { input: 0, output: 0 } : undefined,
    limit: compactObject({
      context: parseLimit(model.limits, "Context Window"),
      output: parseLimit(model.limits, "Maximum Output"),
    }),
    modalities: recognizesSpeech
      ? { input: ["audio"], output: ["text"] }
      : {
          input: clonesVoices ? ["text", "audio"] : ["text"],
          output: ["audio"],
        },
  });
}

export const xiaomiProvider: ProviderDefinition = {
  name: "xiaomi",
  outputDirectory: "data/providers/xiaomi/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 1);

    const [response, modelsPage, pricingPage] = await Promise.all([
      fetchJson(`${siteUrl}/api/v1/models`, {
        schema: responseSchema,
        label: "Xiaomi MiMo API error",
      }),
      fetchText(`${siteUrl}/docs/en-US/quick-start/summary/model.md`, {
        label: "Xiaomi MiMo models page error",
      }),
      fetchText(`${siteUrl}/docs/en-US/price/pay-as-you-go.md`, {
        label: "Xiaomi MiMo pricing page error",
      }).catch(() => ""),
    ]);
    const documentedModels = parseDocumentedModels(modelsPage);
    const documentedIds = new Set(documentedModels.map((model) => model.id));
    const languageModels = response.data
      .map((model) => ({ ...model, id: model.id.replace(/^xiaomi\//, "") }))
      .filter((model) => documentedIds.has(model.id));

    if (languageModels.length === 0) {
      throw new Error("Xiaomi MiMo models page lists no catalog models");
    }

    const freeModelIds = parseFreeModelIds(pricingPage);
    const speechModels = documentedModels
      .filter((model) => model.capabilities.includes("Speech"))
      .map((model) => buildSpeechModel(model, freeModelIds));

    progress?.tick(
      `mimo.mi.com/api/v1/models (${languageModels.length + speechModels.length})`,
      true,
    );

    const records = languageModels.map((model) => {
      const parameters = model.supported_parameters;
      const pricing = Array.isArray(model.pricing)
        ? model.pricing[0]
        : model.pricing;

      return compactObject({
        id: model.id,
        name: model.name?.replace(/\s*[:：]\s*/, ": ") ?? model.id,
        release_date: timestampFromUnixSeconds(model.created),
        features: compactObject({
          attachment: hasAttachmentSource(model.architecture?.input_modalities),
          reasoning: parameters
            ? hasAnyString(parameters, "reasoning", "include_reasoning")
            : undefined,
          tool_call: parameters
            ? hasAnyString(parameters, "tools", "tool_choice")
            : undefined,
          structured_output: parameters
            ? hasAnyString(parameters, "response_format")
            : undefined,
          temperature: parameters
            ? hasAnyString(parameters, "temperature")
            : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(pricing?.prompt),
          output: pricePerMillion(pricing?.completion),
          cache_read: pricePerMillion(pricing?.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: integerGreaterThanZero(model.max_output_length),
        }),
        modalities: compactObject({
          input: filterModalities(model.architecture?.input_modalities),
          output: filterModalities(model.architecture?.output_modalities),
        }),
      });
    });

    return [...records, ...speechModels];
  },
};
