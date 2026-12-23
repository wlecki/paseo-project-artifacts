import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { REMOVED_RETENTION_DAYS } from "../shared/artifacts";
import { artifactSettings, type ArtifactSettingsValues } from "../shared/settings";

export function ArtifactSettingsScreen({ theme }: PluginSurfaceProps) {
  const state = useSettings(artifactSettings);
  const muted = { color: theme.colors.foregroundMuted };

  if (state.status === "loading") return <Text style={muted}>Loading…</Text>;
  if (state.status === "error") return <Text style={{ color: theme.colors.statusDanger }}>{state.error}</Text>;
  if (state.status === "invalid") {
    return (
      <SettingsSection title="Agents">
        <SettingsCard>
          <SettingsRow label="Saved settings are invalid" error={state.error} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const { values, revision } = state;
  const update = (patch: Partial<ArtifactSettingsValues>) => void state.save({ ...values, ...patch }, revision);

  return (
    <SettingsSection title="Agents">
      <SettingsCard>
        <SettingsSwitch
          label="Approve artifact tools without asking"
          hint="Answers permission prompts for artifacts_save, artifacts_list and artifacts_read. Prompts for artifacts_remove and any other tool still reach you."
          value={values.autoApproveTools}
          disabled={state.saving}
          onValueChange={(autoApproveTools) => update({ autoApproveTools })}
        />
        <SettingsSwitch
          label="Tell agents about artifacts"
          hint="Adds a short instruction about the tools when an agent session opens. Applies to sessions opened after the change."
          value={values.appendInstruction}
          disabled={state.saving}
          onValueChange={(appendInstruction) => update({ appendInstruction })}
        />
        <SettingsSwitch
          label="Save finished answers automatically"
          hint="Reads each agent's final reply when a turn ends and saves it if it looks like a standalone document. Every agent in the project can read saved replies, and they stay after the chat is deleted."
          value={values.captureAnswers}
          disabled={state.saving}
          onValueChange={(captureAnswers) => update({ captureAnswers })}
        />
        <SettingsSwitch
          label="Let agents remove artifacts"
          hint={`Gives agents artifacts_remove to clear out temporary, outdated or duplicate artifacts. Removed ones stay under Recently removed in the Artifacts tab for ${REMOVED_RETENTION_DAYS} days, where you can restore them. Applies to sessions opened after the change.`}
          value={values.allowRemoval}
          disabled={state.saving}
          onValueChange={(allowRemoval) => update({ allowRemoval })}
        />
      </SettingsCard>
      {state.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{state.saveError}</Text> : null}
    </SettingsSection>
  );
}
