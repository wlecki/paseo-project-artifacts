import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ARTIFACT_ID_PATTERN, REMOVED_RETENTION_DAYS, type ArtifactRecord } from "../shared/artifacts";
import {
  artifactFilePath,
  getArtifact,
  listArtifacts,
  readPrefix,
  removeArtifacts,
  storeArtifact,
} from "./store";
import { ProjectUnavailableError, lookupFailureMessage, resolveProject, type ProjectRef } from "./project";
import { settings } from "./settings";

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

const NO_STORE_HINT =
  "Give the deliverable to the user in your reply instead, and don't retry this tool in this workspace.";

/** Thrown when the agent's workspace has no artifact store; the text tells the agent what to do. */
class NoStoreError extends Error {}

async function requireProject(context: AgentToolContext): Promise<{ workspaceId: string; project: ProjectRef }> {
  const workspaceId = context.agent.workspaceId;
  if (!workspaceId) {
    throw new NoStoreError(`This agent is not in a Paseo workspace, so it has no project artifacts. ${NO_STORE_HINT}`);
  }
  try {
    return { workspaceId, project: await resolveProject(context.paseo, workspaceId) };
  } catch (error) {
    if (error instanceof ProjectUnavailableError) throw new NoStoreError(`${error.message} ${NO_STORE_HINT}`);
    throw new Error(lookupFailureMessage(error));
  }
}

/** Runs a tool body and turns a missing store into a plain error result instead of a thrown error. */
async function withProject(
  context: AgentToolContext,
  body: (found: { workspaceId: string; project: ProjectRef }) => Promise<AgentToolResult>,
): Promise<AgentToolResult> {
  let found;
  try {
    found = await requireProject(context);
  } catch (error) {
    if (error instanceof NoStoreError) return { isError: true, text: error.message };
    throw error;
  }
  return body(found);
}

function describe(slug: string, record: ArtifactRecord, callerId?: string): string {
  const by =
    callerId !== undefined && record.agentId === callerId ? "you" : (record.agentTitle ?? record.provider ?? "unknown agent");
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
        .describe(
          "Id of an existing artifact to replace. If another agent saved it, its old version stays " +
            "restorable under Recently removed.",
        ),
    })
    .refine((input) => (input.content === undefined) !== (input.path === undefined), {
      message: "Pass exactly one of content or path",
    }),
  async execute(input, context) {
    const startedAt = Date.now();
    const turnId = currentTurn.get(context.agent.id) ?? null;
    return withProject(context, async ({ workspaceId, project }) => {
      const sourcePath =
        input.path === undefined ? undefined : await resolveSourcePath(input.path, context.agent.cwd);
      const { record, kept } = await storeArtifact({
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
        owner: project.owner,
      });
      toolSaves.set(context.agent.id, { turnId, at: startedAt });
      const keptNote = kept
        ? `\nThe previous version is kept as ${kept.id} under Recently removed for ${REMOVED_RETENTION_DAYS} days.`
        : "";
      return {
        text: `Saved artifact ${record.id} "${record.title}" to the Artifacts tab.\n${describe(project.slug, record)}${keptNote}`,
        structuredContent: { id: record.id, path: artifactFilePath(project.slug, record) },
      };
    });
  },
});

export const listArtifactsTool = defineAgentTool({
  name: "artifacts_list",
  title: "List project artifacts",
  description:
    "List the deliverables saved to the Artifacts tab by any agent in any workspace of this project, newest first.",
  input: z.object({}),
  async execute(_input, context) {
    return withProject(context, async ({ project }) => {
      const artifacts = await listArtifacts(project.slug, project.owner);
      if (artifacts.length === 0) return { text: "No artifacts saved in this project yet." };
      return { text: artifacts.map((record) => describe(project.slug, record, context.agent.id)).join("\n") };
    });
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
    return withProject(context, async ({ project }) => {
      const record = await getArtifact(project.slug, id, project.owner);
      const file = artifactFilePath(project.slug, record);
      const header = describe(project.slug, record, context.agent.id);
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
    });
  },
});

const MAX_REMOVE_IDS = 50;

export const removeArtifactTool = defineAgentTool({
  name: "artifacts_remove",
  title: "Remove project artifacts",
  description:
    "Remove artifacts from this project's Artifacts tab when they are no longer needed: ones you " +
    "saved only for temporary work, outdated copies, or duplicates. Leave artifacts other agents " +
    "saved alone unless the user asked or a newer version clearly replaces them. Removed artifacts " +
    `stay under Recently removed in the Artifacts tab for ${REMOVED_RETENTION_DAYS} days, where the ` +
    "user can restore them. Get ids from artifacts_list, which marks your own artifacts as saved by you.",
  input: z.object({
    ids: z
      .array(z.string().regex(ARTIFACT_ID_PATTERN))
      .min(1)
      .max(MAX_REMOVE_IDS)
      .describe("Ids of the artifacts to remove, from artifacts_list"),
    reason: z
      .string()
      .min(1)
      .max(300)
      .describe("Why they are no longer needed, shown to the user, e.g. 'temporary notes for the refactor'"),
  }),
  async execute({ ids, reason }, context) {
    // The session got this tool when the setting was on. The user may have turned it off since.
    if (!settings().allowRemoval) {
      return {
        isError: true,
        text: "Removing artifacts is turned off in the Artifacts plugin settings. Tell the user which ones look unneeded instead.",
      };
    }
    if (reason.trim().length === 0) {
      return { isError: true, text: "Give a reason: say why these artifacts are no longer needed." };
    }
    return withProject(context, async ({ project }) => {
      const { removed, missing } = await removeArtifacts(
        project.slug,
        [...new Set(ids)],
        {
          agentId: context.agent.id,
          agentTitle: context.agent.title,
          provider: context.agent.provider,
          workspaceName: project.workspaceName,
          reason,
        },
        { signal: context.signal, owner: project.owner },
      );
      const lines = removed.map((record) => `- ${record.id}: ${record.title} (${record.filename})`);
      const parts = [
        removed.length > 0
          ? `Removed ${removed.length} artifact${removed.length === 1 ? "" : "s"} from the Artifacts tab. ` +
            `The user can restore them under Recently removed for ${REMOVED_RETENTION_DAYS} days.\n${lines.join("\n")}`
          : "Nothing was removed.",
        missing.length > 0 ? `Not found in this project: ${missing.join(", ")}` : null,
      ];
      return {
        text: parts.filter((part) => part !== null).join("\n"),
        structuredContent: { removed: removed.map((record) => record.id), missing },
        ...(removed.length === 0 ? { isError: true } : {}),
      };
    });
  },
});

/** The tools that only read or add, which the auto-approve setting may answer for. */
export const artifactTools = [saveArtifactTool, listArtifactsTool, readArtifactTool];

/** What a session gets. Removal is a separate choice and is never approved automatically. */
export function sessionTools(options: { canRemove: boolean }) {
  return options.canRemove ? [...artifactTools, removeArtifactTool] : artifactTools;
}
