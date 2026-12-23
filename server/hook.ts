import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { WORKSPACE_ID_PATTERN, outputInstructions, type UnavailableReason } from "../shared/artifacts";
import { ProjectUnavailableError, resolveIdentity } from "./project";
import { isStaged } from "./rollout";
import { settings } from "./settings";
import { artifactTools, sessionTools } from "./tools";

/**
 * Budget for the project check at agent open. Lookups are cached and shared, so a reload that
 * reopens many agents asks Paseo once per workspace. Past this the tools are added anyway.
 */
export const HOOK_LOOKUP_TIMEOUT_MS = 2_000;

const loggedSkips = new Set<string>();

function logOnce(key: string, message: string): void {
  if (loggedSkips.has(key)) return;
  if (loggedSkips.size > 500) loggedSkips.clear();
  loggedSkips.add(key);
  console.log(`[artifacts] ${message}`);
}

/**
 * Why the workspace has no artifact store, or null when it has one or Paseo couldn't say.
 * An unanswered lookup keeps the tools: they check again when called and explain a failure,
 * while dropping them would leave a working project without artifacts for the whole session.
 */
async function missingStore(paseo: PluginHookContext["paseo"], workspaceId: string): Promise<UnavailableReason | null> {
  try {
    await resolveIdentity(paseo, workspaceId, HOOK_LOOKUP_TIMEOUT_MS);
    return null;
  } catch (error) {
    if (error instanceof ProjectUnavailableError) return error.reason;
    logOnce(
      `lookup:${workspaceId}`,
      `project lookup for workspace ${workspaceId} failed at agent open, adding the tools anyway: ${String(error)}`,
    );
    return null;
  }
}

/**
 * Gives interactive workspace agents the artifact tools and a short instruction. Workspaces
 * without a usable project get neither, since every tool call would fail there.
 * A throw in this callback would fail the agent open, so errors here skip the additions.
 * The catch can't cover what Paseo does with the result afterwards (tool registration,
 * provider instruction updates). Those can still fail an open.
 */
export function registerSessionHook(server: PluginServerContext): () => void {
  return server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    try {
      if (request.purpose !== "interactive" || request.background) return;
      const workspaceId = request.workspaceId;
      if (!workspaceId || !WORKSPACE_ID_PATTERN.test(workspaceId)) return;
      const staged = isStaged(workspaceId, request.cwd);
      if (staged) {
        const reason = await missingStore(paseo, workspaceId);
        if (reason !== null) {
          logOnce(`skip:${workspaceId}:${reason}`, `no artifact tools for workspace ${workspaceId} (${reason})`);
          return;
        }
      }
      const current = settings();
      const canRemove = staged && current.allowRemoval;
      const tools = staged ? sessionTools({ canRemove }) : artifactTools;
      const result = { ...request, tools: [...request.tools, ...tools] };
      if (!current.appendInstruction) return result;
      // Some providers ignore appended instructions. The tool descriptions carry the same hint.
      return {
        ...result,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), outputInstructions({ canRemove })],
      };
    } catch (error) {
      console.error("[artifacts] session hook skipped", error);
      return;
    }
  });
}
