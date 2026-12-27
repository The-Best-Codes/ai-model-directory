import type { ProgressReporter } from "../progress.ts";
import type { ModelRecord } from "../schema.ts";

export type ProviderDefinition = {
  name: string;
  outputDirectory: string;
  paused?: boolean;
  fetchModels: (progress?: ProgressReporter) => Promise<ModelRecord[]>;
};
