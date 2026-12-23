import type { PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { settings } from "./settings";
import { artifactTools, removeArtifactTool } from "./tools";

type PermissionRequest = PluginHookPayload<"agent.permission.before">["request"];

/** Paseo delivers plugin tools through its own MCP server, registered under this name. */
const PASEO_SERVER = "paseo";
/** Only the tools that read or add. artifacts_remove is left to the user on purpose. */
const TOOL_NAMES = new Set(artifactTools.map((tool) => tool.name));
const TOOL_TITLES = new Set(artifactTools.map((tool) => tool.title).filter((title) => !!title));
/** Plugin tools that always go to the user. A request that mentions one is never auto-approved. */
const MANUAL_NAMES = [removeArtifactTool.name];
const MANUAL_TITLES = new Set([removeArtifactTool.title].filter((title) => !!title));

/**
 * The whole string is "<server><separator><tool>": mcp__paseo__x, paseo__x, paseo-x or paseo.x.
 * Anchored and without "/", so a file path like /home/me/paseo/artifacts_save never matches.
 */
const QUALIFIED_TOOL = new RegExp(`^(?:mcp__)?${PASEO_SERVER}(?:__|[-.])([a-z_]+)$`);
/** A quoted tool name inside a sentence, e.g. 'run tool "artifacts_save"?'. */
const QUOTED_TOOL = /"([a-z_]+)"/g;

function field(record: unknown, ...path: string[]): string | null {
  let value: unknown = record;
  for (const key of path) {
    if (!value || typeof value !== "object") return null;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" ? value : null;
}

/** The MCP server and tool newer hosts attach to a tool request (request.mcp), when present. */
function mcpTool(request: PermissionRequest): { server: string; tool: string } | null {
  const server = field(request, "mcp", "server");
  const tool = field(request, "mcp", "tool");
  return server !== null && tool !== null ? { server, tool } : null;
}

function mentionsManualTool(request: PermissionRequest): boolean {
  const texts = [
    request.name,
    request.title,
    request.description,
    field(request.detail, "filePath"),
    field(request.metadata, "rawRequest", "toolCall", "title"),
  ];
  return texts.some(
    (text) =>
      typeof text === "string" && (MANUAL_NAMES.some((name) => text.includes(name)) || MANUAL_TITLES.has(text)),
  );
}

function qualifiedTool(text: string | null): string | null {
  const match = text ? QUALIFIED_TOOL.exec(text) : null;
  return match ? match[1] : null;
}

/**
 * True only when the request clearly names one of this plugin's tools. When the host says which
 * MCP server and tool the request is for, only that counts. Otherwise a request that mentions a
 * tool that always needs the user is refused, and then several forms are accepted, each strict:
 * 1. The tool name qualified with Paseo's MCP server, in the request name or detail path.
 * 2. The request says it comes from Paseo's MCP server and quotes one of our tool names.
 * 3. The request title is one of our tool titles, and the provider's raw tool call has the same title.
 * Anything else stays pending for the user.
 */
export function isOwnToolRequest(request: PermissionRequest): boolean {
  if (request.kind !== "tool") return false;

  const mcp = mcpTool(request);
  if (mcp) return mcp.server === PASEO_SERVER && TOOL_NAMES.has(mcp.tool);
  if (mentionsManualTool(request)) return false;

  for (const text of [request.name, field(request.detail, "filePath")]) {
    const tool = qualifiedTool(text);
    if (tool !== null) return TOOL_NAMES.has(tool);
  }

  if (field(request.metadata, "serverName") === PASEO_SERVER) {
    if (TOOL_NAMES.has(request.name)) return true;
    const quoted = [...(request.description ?? "").matchAll(QUOTED_TOOL)].map((match) => match[1]);
    return quoted.length === 1 && TOOL_NAMES.has(quoted[0]);
  }

  if (request.title !== undefined && TOOL_TITLES.has(request.title)) {
    return field(request.metadata, "rawRequest", "toolCall", "title") === request.title;
  }

  return false;
}

/** Picks a one-time allow when the provider offers named actions, else a plain allow. */
function allowOnce(request: PermissionRequest): { behavior: "allow"; selectedActionId?: string } {
  const allows = (request.actions ?? []).filter((action) => action.behavior === "allow");
  const choice = allows.find((action) => /once/i.test(action.id)) ?? allows[0];
  return choice ? { behavior: "allow", selectedActionId: choice.id } : { behavior: "allow" };
}

/**
 * Approves permission prompts for artifacts_save, artifacts_list and artifacts_read when the
 * "Approve artifact tools without asking" setting is on. The tools limit what they read (the
 * agent's working directory or the temp dir) and where they write (the artifact store).
 * artifacts_remove is not in that list: hiding the user's files always goes through the usual prompt.
 */
export function registerPermissionHook(server: PluginServerContext): () => void {
  return server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    try {
      if (!settings().autoApproveTools || !isOwnToolRequest(request)) return;
      await paseo.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: allowOnce(request),
      });
    } catch (error) {
      // Already answered, or the agent went away. The prompt stays as it was.
      console.error("[artifacts] could not auto-approve a tool request", error);
    }
  });
}
