import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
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
          hint="Answers permission prompts for artifacts_save, artifacts_list and artifacts_read. Prompts for any other tool still reach you."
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
          hint="When an agent finishes a turn, the plugin reads its final reply and saves it to the artifact store if it looks like a standalone document: section headings, enough text, not a coding or status report, no credentials. Every agent in the project can read saved replies, and they stay after the chat is deleted. Child and background agents are skipped."
          value={values.captureAnswers}
          disabled={state.saving}
          onValueChange={(captureAnswers) => update({ captureAnswers })}
        />
      </SettingsCard>
      {state.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{state.saveError}</Text> : null}
    </SettingsSection>
  );
}
