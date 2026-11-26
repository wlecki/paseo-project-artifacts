import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ArtifactsPanel } from "./client/artifacts-panel";
import { ArtifactSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "artifacts",
    title: "Project artifacts",
    icon: "Package",
    locations: ["workspace", "explorer"],
    Component: ArtifactsPanel,
  });
  client.addSettingsScreen({
    id: "settings",
    title: "Project artifacts",
    icon: "Package",
    Component: ArtifactSettingsScreen,
  });
  client.addCommandCenterItem({
    id: "open-artifacts",
    title: "Open project artifacts",
    icon: "Package",
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("artifacts");
    },
  });
  return () => {};
}
