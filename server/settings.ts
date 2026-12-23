import type { PluginServerContext } from "@getpaseo/plugin/server";
import { artifactSettings, DEFAULT_SETTINGS, type ArtifactSettingsValues } from "../shared/settings";

let current: ArtifactSettingsValues = DEFAULT_SETTINGS;
let ready = false;

/**
 * Latest saved settings, or the defaults until the first read finishes or when stored data is
 * invalid. Capturing replies copies chat text to disk and removal hides the user's files, so
 * both stay off in those cases.
 */
export function settings(): ArtifactSettingsValues {
  return ready ? current : { ...current, captureAnswers: false, allowRemoval: false };
}

export function registerArtifactSettings(server: PluginServerContext): () => void {
  const handle = server.registerSettings(artifactSettings);
  const apply = (state: Awaited<ReturnType<typeof handle.read>>) => {
    if (state.status === "ready") {
      current = state.values;
      ready = true;
    } else {
      ready = false;
    }
  };
  void handle
    .read()
    .then((state) => {
      apply(state);
      if (state.status !== "ready") console.error(`[artifacts] settings are invalid, using defaults: ${state.error}`);
    })
    .catch((error: unknown) => console.error("[artifacts] could not read settings", error));
  return handle.subscribe(apply);
}
