import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ARTIFACT_ID_PATTERN, type ArtifactRecord } from "../shared/artifacts";
import { artifactFilePath, getArtifact, listArtifacts, readPrefix, saveArtifact } from "./store";
import { resolveProject, type ProjectRef } from "./project";

const MAX_READ_CHARS = 200_000;
const MAX_READ_BYTES = MAX_READ_CHARS * 4;

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The copy runs in the plugin process, outside the agent's sandbox and permission prompts.
 * So only accept files under the agent's working directory or the temp dir, after symlinks.
 */
async function resolveSourcePath(input: string, cwd: string): Promise<string> {
  const real = await realpath(path.resolve(cwd, input));
  const roots = await Promise.all(
    [cwd, tmpdir()].map((root) => realpath(root).catch(() => null)),
  );
  if (roots.some((root) => root !== null && isInside(real, root))) return real;
  throw new Error(
    `${input} is outside your working directory (${cwd}) and the temp dir. ` +
      "Copy the file into one of them first, or pass its text as `content`.",
  );
}

async function requireProject(context: AgentToolContext): Promise<{ workspaceId: string; project: ProjectRef }> {
  const workspaceId = context.agent.workspaceId;
  if (!workspaceId) throw new Error("This agent is not in a Paseo workspace, so it has no artifacts.");
  return { workspaceId, project: await resolveProject(context.paseo, workspaceId) };
}

function describe(slug: string, record: ArtifactRecord): string {
  const by = record.agentTitle ?? record.provider ?? "unknown agent";
  const where = record.workspaceName ? ` in workspace "${record.workspaceName}"` : "";
  return [
    `- ${record.id}: ${record.title} (${record.filename}, ${record.kind}, ${record.size} bytes)`,
    `  updated ${record.updatedAt} by ${by}${where}`,
    record.origin === "auto"
      ? "  saved automatically from an agent's chat reply, not published with artifacts_save"
      : null,
    `  stored at ${artifactFilePath(slug, record)}`,
    record.description ? `  ${record.description}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// What each agent saved with the tool in its current turn, so the capture doesn't save the reply
// as a second copy. Both maps hold one entry per agent with a running turn.
const currentTurn = new Map<string, string>();
const toolSaves = new Map<string, { turnId: string | null; at: number }>();

/** Called from agent.turn.before. */
export function noteTurnStart(agentId: string, turnId: string | null): void {
  if (turnId === null) currentTurn.delete(agentId);
  else currentTurn.set(agentId, turnId);
}

/** The agent's last tool save: the turn it was in (when known) and when the call started. */
export function lastToolSave(agentId: string): { turnId: string | null; at: number } | undefined {
  return toolSaves.get(agentId);
}

/** Called when a turn ends. Leaves the entries alone when a newer turn already started. */
export function forgetTurn(agentId: string, turnId: string | null): void {
  const current = currentTurn.get(agentId);
  if (current !== undefined && current !== turnId) return;
  currentTurn.delete(agentId);
  toolSaves.delete(agentId);
}

export const saveArtifactTool = defineAgentTool({
  name: "artifacts_save",
  title: "Save project artifact",
  description:
    "Save a standalone deliverable for the user (research notes, report, written summary the user " +
    "asked for, image, chart, spreadsheet, PDF) to the Artifacts tab. Always save every standalone " +
    "deliverable you give the user, without being asked. Not for source code, tests, project docs, or " +
    "progress and status updates about the work itself; keep code and docs in the repository. " +
    "Every agent in every workspace of this project " +
    "can see it. Pass `content` for Markdown or plain text, or `path` to copy a file you already " +
    "generated. `path` must be inside your working directory or the temp dir. To update an earlier " +
    "artifact, call this again with its id as `replace_id`; don't edit the stored file in place.",
  input: z
    .object({
      title: z.string().min(1).max(200).describe("Short human title shown in the Artifacts tab"),
      content: z.string().optional().describe("Markdown or text body. Use this or `path`."),
      path: z
        .string()
        .optional()
        .describe("Path to an existing file to copy, absolute or relative to your working directory"),
      filename: z
        .string()
        .optional()
        .describe("File name with extension, e.g. findings.md or chart.png. Defaults from title or path."),
      description: z.string().max(500).optional().describe("One line on what this is"),
      replace_id: z
        .string()
        .regex(ARTIFACT_ID_PATTERN)
        .optional()
        .describe("Id of an existing artifact to replace"),
    })
    .refine((input) => (input.content === undefined) !== (input.path === undefined), {
      message: "Pass exactly one of content or path",
    }),
  async execute(input, context) {
    const startedAt = Date.now();
    const turnId = currentTurn.get(context.agent.id) ?? null;
    const { workspaceId, project } = await requireProject(context);
    const sourcePath =
      input.path === undefined ? undefined : await resolveSourcePath(input.path, context.agent.cwd);
    const record = await saveArtifact({
      storeKey: project.slug,
      title: input.title,
      description: input.description,
      content: input.content,
      sourcePath,
      filename: input.filename,
      replaceId: input.replace_id,
      agent: {
        id: context.agent.id,
        title: context.agent.title,
        provider: context.agent.provider,
      },
      workspace: { id: workspaceId, name: project.workspaceName },
      origin: "tool",
      signal: context.signal,
    });
    toolSaves.set(context.agent.id, { turnId, at: startedAt });
    return {
      text: `Saved artifact ${record.id} "${record.title}" to the Artifacts tab.\n${describe(project.slug, record)}`,
      structuredContent: { id: record.id, path: artifactFilePath(project.slug, record) },
    };
  },
});

export const listArtifactsTool = defineAgentTool({
  name: "artifacts_list",
  title: "List project artifacts",
  description:
    "List the deliverables saved to the Artifacts tab by any agent in any workspace of this project, newest first.",
  input: z.object({}),
  async execute(_input, context) {
    const { project } = await requireProject(context);
    const artifacts = await listArtifacts(project.slug);
    if (artifacts.length === 0) return { text: "No artifacts saved in this project yet." };
    return { text: artifacts.map((record) => describe(project.slug, record)).join("\n") };
  },
});

export const readArtifactTool = defineAgentTool({
  name: "artifacts_read",
  title: "Read project artifact",
  description:
    "Read a deliverable from this project's Artifacts tab. Returns the text for Markdown and text " +
    "files, and the stored file path for images and other binary files so you can open them yourself.",
  input: z.object({ id: z.string().regex(ARTIFACT_ID_PATTERN).describe("Artifact id from artifacts_list") }),
  async execute({ id }, context) {
    const { project } = await requireProject(context);
    const record = await getArtifact(project.slug, id);
    const file = artifactFilePath(project.slug, record);
    const header = describe(project.slug, record);
    if (record.kind !== "markdown" && record.kind !== "text") {
      return { text: `${header}\n\nBinary file; open it from the stored path above.` };
    }
    const { buffer, truncated } = await readPrefix(file, MAX_READ_BYTES);
    const text = buffer.toString("utf8");
    const body =
      truncated || text.length > MAX_READ_CHARS
        ? `${text.slice(0, MAX_READ_CHARS)}\n\n[Truncated at ${MAX_READ_CHARS} characters; read the stored file for the rest.]`
        : text;
    return { text: `${header}\n\n${body}` };
  },
});

export const artifactTools = [saveArtifactTool, listArtifactsTool, readArtifactTool];
