import { load } from "cheerio";
import Decimal from "decimal.js";
import { z } from "zod";

import { fetchJson, fetchText } from "../lib/http.ts";
import { compactObject } from "../lib/object.ts";
import { integerGreaterThanZero, pricePerMillion } from "../lib/model.ts";
import { filterModalities, hasAttachmentSource } from "./helpers.ts";
import type { ProviderDefinition } from "./types.ts";

const apiModelSchema = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).optional(),
  output_modalities: z.array(z.string()).optional(),
  context_length: z.number().optional(),
  max_output_tokens: z.number().optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      input_cache_read: z.string().optional(),
    })
    .optional(),
});

const responseSchema = z.object({ data: z.array(apiModelSchema).min(1) });

const docsUrl = "https://engy.ai/docs";
const placeholderOutputShare = new Decimal("0.9");

async function fetchCheckpoints(): Promise<Map<string, string>> {
  const $ = load(
    await fetchText(`${docsUrl}/get-started/models-and-pricing`, {
      label: "Engy models docs error",
    }),
  );
  const table = $("table")
    .filter((_, element) => $(element).find("th").eq(1).text() === "Checkpoint")
    .first();
  const checkpoints = new Map(
    table
      .find("tbody tr")
      .toArray()
      .map((row) => {
        const cells = $(row).find("td");
        return [cells.eq(0).text().trim(), cells.eq(1).text().trim()] as const;
      })
      .filter(
        ([id, checkpoint]) => id && /^[^/\s]+\/[^/\s]+$/.test(checkpoint),
      ),
  );

  if (checkpoints.size === 0) {
    throw new Error("Engy models docs returned no checkpoints");
  }

  return checkpoints;
}

async function fetchReasoningCheckpoints(
  checkpoints: ReadonlyMap<string, string>,
): Promise<Set<string>> {
  const $ = load(
    await fetchText(`${docsUrl}/using-the-api/reasoning`, {
      label: "Engy reasoning docs error",
    }),
  );
  const reasoningCheckpoints = new Set(
    $("table")
      .filter((_, element) => $(element).find("th").eq(0).text() === "You send")
      .first()
      .find("th")
      .toArray()
      .flatMap((heading) => $(heading).text().split(","))
      .map((id) => checkpoints.get(id.trim()))
      .filter((checkpoint) => checkpoint !== undefined),
  );

  if (reasoningCheckpoints.size === 0) {
    throw new Error("Engy reasoning docs returned no models");
  }

  return reasoningCheckpoints;
}

function outputLimit(
  model: z.infer<typeof apiModelSchema>,
): number | undefined {
  const output = integerGreaterThanZero(model.max_output_tokens);

  return output !== undefined &&
    model.context_length !== undefined &&
    placeholderOutputShare.mul(model.context_length).floor().lte(output)
    ? undefined
    : output;
}

export const engyProvider: ProviderDefinition = {
  name: "engy",
  outputDirectory: "data/providers/engy/models",
  async fetchModels(progress) {
    progress?.beginPhase("fetching", 3);

    const response = await fetchJson("https://api.engy.ai/v1/models", {
      schema: responseSchema,
      label: "Engy API error",
    });

    progress?.tick(`api.engy.ai/v1/models (${response.data.length})`, true);

    const checkpoints = await fetchCheckpoints();

    progress?.tick(
      `engy.ai/docs/get-started/models-and-pricing (${checkpoints.size})`,
      true,
    );

    const reasoningCheckpoints = await fetchReasoningCheckpoints(checkpoints);

    progress?.tick(
      `engy.ai/docs/using-the-api/reasoning (${reasoningCheckpoints.size})`,
      true,
    );

    return response.data.map((model) => {
      const checkpoint = checkpoints.get(model.id);

      return compactObject({
        id: model.id,
        name: model.id,
        open_weights: checkpoint ? true : undefined,
        features: compactObject({
          attachment: hasAttachmentSource(model.input_modalities),
          reasoning:
            checkpoint && reasoningCheckpoints.has(checkpoint)
              ? true
              : undefined,
        }),
        pricing: compactObject({
          input: pricePerMillion(model.pricing?.prompt),
          output: pricePerMillion(model.pricing?.completion),
          cache_read: pricePerMillion(model.pricing?.input_cache_read),
        }),
        limit: compactObject({
          context: integerGreaterThanZero(model.context_length),
          output: outputLimit(model),
        }),
        modalities: compactObject({
          input: filterModalities(model.input_modalities),
          output: filterModalities(model.output_modalities),
        }),
      });
    });
  },
};
