import type { PluginHookPayload, PluginHookResult, PluginServerContext } from "@getpaseo/plugin/server";
import { settings } from "./settings";
import { artifactTools, removeArtifactTool } from "./tools";

type PermissionRequest = PluginHookPayload<"agent.permission.before">["request"];

/** Paseo delivers plugin tools through its own MCP server, registered under this name. */
const PASEO_SERVER = "paseo";
/** Only the tools that read or add. artifacts_remove is left to the user on purpose. */
const TOOL_NAMES = new Set(artifactTools.map((tool) => tool.name));
const TOOL_TITLES = new Map(artifactTools.map((tool) => [tool.title, tool.name]));
/** Plugin tools that always go to the user. A request that mentions one is never auto-approved. */
const MANUAL_NAMES = [removeArtifactTool.name];
const MANUAL_TITLES = new Set([removeArtifactTool.title].filter((title) => !!title));

/**
 * The whole string is "<server><separator><tool>": mcp__paseo__x, paseo__x, paseo-x or paseo.x.
 * Anchored and without "/", so a file path like /home/me/paseo/artifacts_save never matches.
 */
const QUALIFIED_TOOL = new RegExp(`^(?:mcp__${PASEO_SERVER}__|${PASEO_SERVER}(?:__|[-.]))([a-z_]+)$`);
/** Older hosts pass the tool name in the MCP approval message. */
const MCP_APPROVAL = /^Allow the paseo MCP server to run tool "([a-z_]+)"\?$/;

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
    field(request.metadata, "rawRequest", "toolCall", "name"),
    field(request.metadata, "rawRequest", "toolCall", "_meta", "tool_name"),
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

/** Prefer the host's MCP identity. Never fall back to a display name for a malformed identity. */
export function isOwnToolRequest(request: PermissionRequest): boolean {
  if (request.kind !== "tool" || mentionsManualTool(request)) return false;
  const server = field(request.metadata, "serverName");
  if (server !== null && server !== PASEO_SERVER) return false;
  if ("mcp" in request) {
    const mcp = mcpTool(request);
    return mcp !== null && mcp.server === PASEO_SERVER && TOOL_NAMES.has(mcp.tool);
  }

  const name = qualifiedTool(request.name);
  const call = request.metadata?.rawRequest;
  if (call) {
    // ACP can copy a tool's title into both fields. Check the actual tool behind the title or path.
    const rawName = field(call, "toolCall", "name") ?? field(call, "toolCall", "_meta", "tool_name");
    const tool = qualifiedTool(rawName);
    if (!tool || !TOOL_NAMES.has(tool)) return false;
    if (name !== null) return name === tool;
    if (qualifiedTool(field(request.detail, "filePath")) === tool) return true;
    return (
      request.title !== undefined &&
      TOOL_TITLES.get(request.title) === tool &&
      field(call, "toolCall", "title") === request.title
    );
  }

  if (name !== null) return TOOL_NAMES.has(name);
  if (server !== PASEO_SERVER) return false;
  if (TOOL_NAMES.has(request.name)) return true;
  if (request.name !== "CodexMcpElicitation") return false;
  const match = MCP_APPROVAL.exec(request.description ?? "");
  return !!match && TOOL_NAMES.has(match[1]);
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
  return server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    try {
      if (!settings().autoApproveTools || !isOwnToolRequest(request)) return;
      // Paseo added caller context with decision hooks. Older hosts ignore return values
      // and already have a pending request when this hook runs.
      const decision = "account" in context || "origin" in context ? ({ type: "allow" } as const) : undefined;
      if (!decision) {
        await context.paseo.agents.ref(agent.id).respondToPermission({
          requestId: request.id,
          response: allowOnce(request),
        });
      }
      return decision as PluginHookResult<"agent.permission.before">;
    } catch (error) {
      // Already answered, or the agent went away. The prompt stays as it was.
      console.error("[artifacts] could not auto-approve a tool request", error);
    }
  });
}
