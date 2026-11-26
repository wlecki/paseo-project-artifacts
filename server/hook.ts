import type { PluginServerContext } from "@getpaseo/plugin/server";
import { WORKSPACE_ID_PATTERN, outputInstructions } from "../shared/artifacts";
import { settings } from "./settings";
import { artifactTools } from "./tools";

/**
 * Workspaces that get the tools. null means every workspace.
 * Set a list of workspace ids to try a risky change on a test workspace first.
 */
export const HOOK_WORKSPACE_ALLOWLIST: readonly string[] | null = null;

/**
 * Gives interactive workspace agents the artifact tools and a one-line instruction.
 * A throw in this callback would fail the agent open, so errors here skip the additions.
 * The catch can't cover what Paseo does with the result afterwards (tool registration,
 * provider instruction updates). Those can still fail an open.
 */
export function registerSessionHook(server: PluginServerContext): () => void {
  return server.addHook("agent.open.before", async ({ request }) => {
    try {
      if (request.purpose !== "interactive" || request.background) return;
      if (!request.workspaceId || !WORKSPACE_ID_PATTERN.test(request.workspaceId)) return;
      if (HOOK_WORKSPACE_ALLOWLIST && !HOOK_WORKSPACE_ALLOWLIST.includes(request.workspaceId)) return;
      const result = { ...request, tools: [...request.tools, ...artifactTools] };
      if (!settings().appendInstruction) return result;
      // Some providers ignore appended instructions. The tool descriptions carry the same hint.
      return {
        ...result,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), outputInstructions()],
      };
    } catch (error) {
      console.error("[artifacts] session hook skipped", error);
      return;
    }
  });
}
