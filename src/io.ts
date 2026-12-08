import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ZodError } from "zod";

import {
  applyExtendsOmit,
  formatZodError,
  mergeModelSources,
  normalizeModel,
  normalizeModelId,
  parseMetadataToml,
  parseModelToml,
  serializeModelToml,
} from "./lib/model.ts";
import type { ProgressBar } from "./progress.ts";
import type { ProviderDefinition } from "./providers/types.ts";
import type { MetadataRecord, ModelRecord } from "./schema.ts";

export type ProviderRunResult = {
  written: number;
  errors: number;
};

async function readMetadata(
  modelDirectory: string,
): Promise<MetadataRecord | null> {
  const file = Bun.file(join(modelDirectory, "metadata.toml"));

  if (!(await file.exists())) {
    return null;
  }

  return parseMetadataToml(await file.text());
}

async function readExtendsTarget(
  rootDirectory: string,
  metadata: MetadataRecord | null,
): Promise<ModelRecord | null> {
  if (!metadata?.extends) {
    return null;
  }

  const targetFile = Bun.file(
    join(
      rootDirectory,
      "data",
      "providers",
      metadata.extends.path,
      "index.toml",
    ),
  );

  if (!(await targetFile.exists())) {
    throw new Error(
      `extends.path '${metadata.extends.path}' does not exist on disk`,
    );
  }

  const target = parseModelToml(await targetFile.text());

  return applyExtendsOmit(target, metadata.extends.omit);
}

async function readExistingModelId(
  modelDirectory: string,
): Promise<string | null> {
  const file = Bun.file(join(modelDirectory, "index.toml"));

  if (!(await file.exists())) {
    return null;
  }

  try {
    return parseModelToml(await file.text()).id;
  } catch {
    return null;
  }
}

function disambiguatedDirectoryName(directoryName: string, id: string) {
  const digest = new Bun.CryptoHasher("sha256")
    .update(id)
    .digest("hex")
    .slice(0, 8);

  return `${directoryName}-${digest}`;
}

async function assignModelDirectories(
  outputDirectory: string,
  models: ModelRecord[],
  progress: ProgressBar,
): Promise<Map<string, ModelRecord>> {
  const groups = new Map<string, Map<string, ModelRecord>>();

  for (const model of models) {
    const directoryName = normalizeModelId(model.id);

    if (!directoryName) {
      progress.log(`Skipping ${model.id}: normalized model directory is empty`);
      continue;
    }

    const group = groups.get(directoryName) ?? new Map<string, ModelRecord>();
    group.set(model.id, model);
    groups.set(directoryName, group);
  }

  const modelsByDirectory = new Map<string, ModelRecord>();

  for (const [directoryName, group] of groups) {
    if (group.size === 1) {
      const [model] = group.values();

      if (model) {
        modelsByDirectory.set(directoryName, model);
      }

      continue;
    }

    const occupant = await readExistingModelId(
      join(outputDirectory, directoryName),
    );
    const ids = [...group.keys()].sort();
    const primaryId = occupant && group.has(occupant) ? occupant : ids[0];
    const placements: string[] = [];

    for (const id of ids) {
      const model = group.get(id);

      if (!model) {
        continue;
      }

      const assignedDirectory =
        id === primaryId
          ? directoryName
          : disambiguatedDirectoryName(directoryName, id);
      modelsByDirectory.set(assignedDirectory, model);
      placements.push(`${id} -> ${assignedDirectory}`);
    }

    progress.log(
      `Directory collision at ${directoryName}: ${placements.join(", ")}`,
    );
  }

  return modelsByDirectory;
}

async function removeStaleModelDirectories(
  outputDirectory: string,
  activeDirectories: ReadonlySet<string>,
  progress: ProgressBar,
): Promise<void> {
  const entries = await readdir(outputDirectory, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || activeDirectories.has(entry.name)) {
      continue;
    }

    const directoryPath = join(outputDirectory, entry.name);
    const metadata = await readMetadata(directoryPath).catch(() => null);

    if (metadata?.preserve === true) {
      continue;
    }

    await rm(directoryPath, { recursive: true, force: true });
    progress.log(`Removed stale model directory: ${entry.name}`);
  }
}

async function countExistingModelDirectories(
  outputDirectory: string,
): Promise<number> {
  try {
    const entries = await readdir(outputDirectory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).length;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code: string }).code === "ENOENT"
    ) {
      return 0;
    }

    throw error;
  }
}

export async function writeProviderModels(
  rootDirectory: string,
  provider: ProviderDefinition,
  progress: ProgressBar,
): Promise<ProviderRunResult> {
  const outputDirectory = join(rootDirectory, provider.outputDirectory);
  const existingCount = await countExistingModelDirectories(outputDirectory);
  const apiModels = await provider.fetchModels(progress);

  if (apiModels.length === 0 && existingCount > 0) {
    throw new Error(
      `Refusing to wipe ${existingCount} existing model(s): fetch returned 0 models`,
    );
  }

  if (
    existingCount >= 10 &&
    apiModels.length < Math.ceil(existingCount * 0.5)
  ) {
    throw new Error(
      `Refusing to overwrite ${existingCount} existing model(s) with only ${apiModels.length} fetched (drop > 50%); likely a partial/failed fetch`,
    );
  }

  await mkdir(outputDirectory, { recursive: true });

  const modelsByDirectory = await assignModelDirectories(
    outputDirectory,
    apiModels,
    progress,
  );
  const models = [...modelsByDirectory.entries()];

  progress.beginPhase("writing", models.length);

  let written = 0;
  let errors = 0;

  for (const [directoryName, model] of models) {
    const modelDirectory = join(outputDirectory, directoryName);
    const outputFile = join(modelDirectory, "index.toml");

    try {
      await mkdir(modelDirectory, { recursive: true });

      const normalized = normalizeModel(model);
      const metadata = await readMetadata(modelDirectory);
      const extendsTarget = await readExtendsTarget(rootDirectory, metadata);

      const finalModel = mergeModelSources({
        api: normalized,
        manual_data: metadata?.manual_data ?? null,
        extends: extendsTarget,
        priorities: metadata?.priorities,
      });

      await Bun.write(outputFile, serializeModelToml(finalModel));
      written += 1;
      progress.tick(model.id, true);
    } catch (error) {
      errors += 1;

      if (error instanceof ZodError) {
        progress.log(`Skipping ${model.id}: ${formatZodError(error)}`);
      } else {
        progress.log(
          `Skipping ${model.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      progress.tick(model.id, false);
    }
  }

  await removeStaleModelDirectories(
    outputDirectory,
    new Set(modelsByDirectory.keys()),
    progress,
  );

  return { written, errors };
}
