import type { PluginWorkspaceCommandContext } from "@getpaseo/plugin/client";

/** The part of PluginWorkspaceLayout this plugin uses. Older SDK types don't have it. */
interface LayoutOpener {
  open(target: { panelId: string }): unknown;
}

/**
 * Opens a panel of this plugin from a workspace command. workspaceLayout arrived in Paseo 0.19.0;
 * openPanel (deprecated) keeps older apps working.
 */
export function openWorkspacePanel(context: Pick<PluginWorkspaceCommandContext, "openPanel">, panelId: string): void {
  const layout = (context as { workspaceLayout?: Partial<LayoutOpener> }).workspaceLayout;
  if (typeof layout?.open === "function") layout.open({ panelId });
  else context.openPanel(panelId);
}
