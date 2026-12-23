import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const artifactSettings = defineSettings({
  id: "artifacts",
  scope: "host",
  version: 3,
  schema: z.object({
    /** Answer permission prompts for artifacts_save, artifacts_list and artifacts_read. */
    autoApproveTools: z.boolean().default(true),
    /** Append a short instruction about the tools when an agent session opens. */
    appendInstruction: z.boolean().default(true),
    /** Read each agent's final reply and save the ones that look like a document. */
    captureAnswers: z.boolean().default(true),
    /** Give agents the artifacts_remove tool. */
    allowRemoval: z.boolean().default(true),
  }),
  // Version 2 added captureAnswers, version 3 allowRemoval. Keep the saved values; the schema
  // fills in the new defaults.
  migrate: (values) => (values && typeof values === "object" ? values : {}),
});

export type ArtifactSettingsValues = z.output<typeof artifactSettings.schema>;

export const DEFAULT_SETTINGS: ArtifactSettingsValues = {
  autoApproveTools: true,
  appendInstruction: true,
  captureAnswers: true,
  allowRemoval: true,
};
