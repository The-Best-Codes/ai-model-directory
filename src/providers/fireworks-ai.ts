import Decimal from "decimal.js";
import { markdownTables, plainMarkdown } from "../lib/docs.ts";
import { fetchText } from "../lib/http.ts";
import {
  integerGreaterThanZero,
  timestampFromUnixSeconds,
} from "../lib/model.ts";
import { compactObject } from "../lib/object.ts";
import type { ModelModality, ModelRecord } from "../schema.ts";
import type { ProviderDefinition } from "./types.ts";

type FireworksMoney = {
  units?: string;
  nanos?: number;
};

type FireworksSkuInfo = {
  sku?: string;
  amount?: FireworksMoney;
};

type FireworksTimestamp = {
  seconds?: string;
};

type FireworksBaseModelDetails = {
  parameterCount?: string;
  moe?: boolean;
};

type FireworksModel = {
  name: string;
  displayName?: string;
  public?: boolean;
  kind?: number;
  contextLength?: number;
  supportsImageInput?: boolean;
  supportsTools?: boolean;
  supportsServerless?: boolean;
  decisionsOnly?: boolean;
  tunable?: boolean;
  supportsLora?: boolean;
  closedSourceModel?: boolean;
  huggingFaceUrl?: string;
  githubUrl?: string;
  skuInfos?: FireworksSkuInfo[];
  createTime?: FireworksTimestamp;
  updateTime?: FireworksTimestamp;
  baseModelDetails?: FireworksBaseModelDetails;
};

const allModalities: readonly ModelModality[] = [
  "text",
  "image",
  "audio",
  "video",
  "file",
];

const textGenerationKinds: ReadonlySet<number> = new Set([1, 2, 3, 9]);
const imageGenerationKinds: ReadonlySet<number> = new Set([4, 5]);
const embeddingKinds: ReadonlySet<number> = new Set([10]);

function timestampFromFireworks(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const normalized = value.replace(/^\$n/, "");
  return /^\d+$/.test(normalized) ? normalized : undefined;
}

function priceFromMoney(
  amount: FireworksMoney | undefined,
): number | undefined {
  if (!amount) {
    return undefined;
  }

  const unitsValue = amount.units?.replace(/^\$n/, "") ?? "0";
  const total = new Decimal(unitsValue)
    .plus(new Decimal(amount.nanos ?? 0).div(1_000_000_000))
    .toNumber();

  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

function decodePagePayload(html: string): string {
  const chunks = html.matchAll(
    /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g,
  );

  return [...chunks].map((chunk) => JSON.parse(chunk[1]!) as string).join("");
}

function extractModelsArray(html: string): FireworksModel[] {
  const payload = decodePagePayload(html);
  const marker = '"models":[{"$typeName":"gateway.Model"';
  const start = payload.indexOf(marker);

  if (start === -1) {
    throw new Error("Fireworks model catalog not found in page source");
  }

  const arrayStart = payload.indexOf("[", start);

  if (arrayStart === -1) {
    throw new Error("Fireworks model catalog array start not found");
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayEnd = -1;

  for (let index = arrayStart; index < payload.length; index += 1) {
    const character = payload[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === "\\") {
      escaped = true;
      continue;
    }

    if (character === '"') {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (character === "[") {
      depth += 1;
      continue;
    }

    if (character === "]") {
      depth -= 1;

      if (depth === 0) {
        arrayEnd = index + 1;
        break;
      }
    }
  }

  if (arrayEnd === -1) {
    throw new Error("Fireworks model catalog array end not found");
  }

  const parsed = JSON.parse(payload.slice(arrayStart, arrayEnd));

  if (!Array.isArray(parsed)) {
    throw new Error("Fireworks model catalog did not decode to an array");
  }

  return parsed as FireworksModel[];
}

function collectPricing(skuInfos: FireworksSkuInfo[] | undefined) {
  const pricing: NonNullable<ModelRecord["pricing"]> = {};

  for (const entry of skuInfos ?? []) {
    const sku = entry.sku?.toLowerCase() ?? "";
    const value = priceFromMoney(entry.amount);

    if (value === undefined) {
      continue;
    }

    if (sku.includes("input tokens (uncached)")) {
      pricing.input = value;
      continue;
    }

    if (sku.includes("input tokens (cached)")) {
      pricing.cache_read = value;
      continue;
    }

    if (sku.includes("output tokens")) {
      pricing.output = value;
      continue;
    }

    if (sku.includes("embedding input tokens")) {
      pricing.input = value;
      continue;
    }

    if (sku.includes("input tokens") && pricing.input === undefined) {
      pricing.input = value;
      continue;
    }

    if (sku.includes("tokens") && pricing.input === undefined) {
      pricing.input = value;
    }
  }

  return compactObject(pricing);
}

function isHuggingFaceRepository(url: string | undefined): boolean {
  return /^https:\/\/huggingface\.co\/[^/]+\/[^/]+/.test(url ?? "");
}

function openWeights(model: FireworksModel): boolean | undefined {
  if (model.closedSourceModel) {
    return false;
  }

  return isHuggingFaceRepository(model.huggingFaceUrl) ? true : undefined;
}

function parseMediaInputs(markdown: string): Map<string, ModelModality[]> {
  const table = markdownTables(markdown).find(
    ([header]) => header?.[1] === "Input support",
  );

  if (!table) {
    throw new Error("Fireworks video and audio input table not found");
  }

  return new Map(
    table.slice(1).map(([model = "", support = ""]) => {
      const inputs = support.toLowerCase().split(/,\s*/);

      return [
        modelNameKey(plainMarkdown(model).replace(/\(.*\)/, "")),
        allModalities.filter((entry) => inputs.includes(entry)),
      ];
    }),
  );
}

function modelNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9.]/g, "");
}

function collectModalities(
  model: FireworksModel,
  mediaInputs: Map<string, ModelModality[]>,
): ModelRecord["modalities"] {
  const input = new Set<ModelModality>(
    mediaInputs.get(modelNameKey(model.displayName ?? "")),
  );
  const output = new Set<ModelModality>();

  if (model.kind !== undefined && embeddingKinds.has(model.kind)) {
    input.add("text");
  }

  if (model.kind !== undefined && textGenerationKinds.has(model.kind)) {
    input.add("text");

    if (!model.decisionsOnly) {
      output.add("text");
    }
  }

  if (model.supportsImageInput) {
    input.add("image");
  }

  if (model.kind !== undefined && imageGenerationKinds.has(model.kind)) {
    input.add("text");
    output.add("image");
  }

  return compactObject({
    input:
      input.size > 0
        ? allModalities.filter((entry) => input.has(entry))
        : undefined,
    output:
      output.size > 0
        ? allModalities.filter((entry) => output.has(entry))
        : undefined,
  });
}

function toModelRecord(
  model: FireworksModel,
  mediaInputs: Map<string, ModelModality[]>,
): ModelRecord {
  const modalities = collectModalities(model, mediaInputs);
  const inputModalities = modalities?.input ?? [];
  const outputModalities = modalities?.output ?? [];

  return compactObject({
    id: model.name,
    name: model.displayName ?? model.name,
    // release_date: timestampFromFireworks(model.createTime?.seconds), // Omitted for now, as it changes too often
    // last_updated: timestampFromFireworks(model.updateTime?.seconds), // Omitted for now, as it changes too often
    open_weights: openWeights(model),
    features: compactObject({
      attachment:
        inputModalities.some((entry) => entry !== "text") ||
        outputModalities.some((entry) => entry !== "text") ||
        undefined,
      tool_call: model.supportsTools,
    }),
    pricing: model.supportsServerless
      ? collectPricing(model.skuInfos)
      : undefined,
    limit: compactObject({
      context: integerGreaterThanZero(model.contextLength),
    }),
    modalities,
  }) as ModelRecord;
}

export const fireworksAiProvider: ProviderDefinition = {
  name: "fireworks-ai",
  outputDirectory: "data/providers/fireworks-ai/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 2);

    const html = await fetchText("https://app.fireworks.ai/models?filter=All", {
      init: { redirect: "follow" },
      label: "Fireworks model library error",
    });

    const mediaInputs = parseMediaInputs(
      await fetchText(
        "https://docs.fireworks.ai/guides/video-audio-inputs.md",
        { label: "Fireworks video and audio inputs docs error" },
      ),
    );

    progress?.tick("docs.fireworks.ai/guides/video-audio-inputs", true);

    const models = extractModelsArray(html)
      .filter((model) => model.public !== false)
      .map((model) => toModelRecord(model, mediaInputs));

    progress?.tick(
      `app.fireworks.ai/models?filter=All (${models.length})`,
      true,
    );

    return models;
  },
};
