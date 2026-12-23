// Client helpers that don't need React Native.
import { done, eq, root } from "./env";

const { openWorkspacePanel } = await import(root + "/client/open-panel.ts");

// Paseo 0.19+: the workspace layout opens the panel, and openPanel isn't called.
const calls: string[] = [];
const layout = {
  opened: [] as unknown[],
  open(target: unknown) {
    this.opened.push(target);
    return { tabId: "t1", paneId: "p1" };
  },
};
openWorkspacePanel({ workspaceLayout: layout, openPanel: (id: string) => calls.push(id) } as never, "artifacts");
eq([layout.opened, calls], [[{ panelId: "artifacts" }], []], "workspaceLayout.open when available");

// Older apps: only openPanel.
openWorkspacePanel({ openPanel: (id: string) => calls.push(id) } as never, "artifacts");
eq(calls, ["artifacts"], "openPanel fallback");

// A context with a broken layout value still opens the panel.
openWorkspacePanel({ workspaceLayout: {}, openPanel: (id: string) => calls.push(id) } as never, "artifacts");
eq(calls, ["artifacts", "artifacts"], "fallback when workspaceLayout has no open");

done("client");
