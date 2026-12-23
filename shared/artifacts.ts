import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const ARTIFACT_ID_PATTERN = /^art_[a-z0-9]{6,40}$/;

const workspaceId = z.string().regex(WORKSPACE_ID_PATTERN);
const artifactId = z.string().regex(ARTIFACT_ID_PATTERN);

export const artifactKind = z.enum(["markdown", "text", "image", "binary"]);
export type ArtifactKind = z.infer<typeof artifactKind>;

export const artifactRecord = z.object({
  id: artifactId,
  title: z.string(),
  description: z.string().nullable(),
  filename: z.string(),
  kind: artifactKind,
  mime: z.string(),
  size: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  provider: z.string().nullable(),
  /** Workspace the artifact was saved from. Artifacts are shared by every workspace of a project. */
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  sourcePath: z.string().nullable(),
  /** "tool": an agent saved it with artifacts_save. "auto": captured from an agent's final reply. */
  origin: z.enum(["tool", "auto"]).default("tool"),
});
export type ArtifactRecord = z.infer<typeof artifactRecord>;

/** How long a removed artifact stays under "Recently removed" before it's deleted for good. */
export const REMOVED_RETENTION_DAYS = 30;

/** An artifact an agent removed. Kept, with its file, until it's restored or expires. */
export const removedArtifactRecord = artifactRecord.extend({
  removal: z.object({
    at: z.string(),
    agentId: z.string().nullable(),
    agentTitle: z.string().nullable(),
    provider: z.string().nullable(),
    workspaceName: z.string().nullable(),
    reason: z.string().nullable(),
  }),
});
export type RemovedArtifactRecord = z.infer<typeof removedArtifactRecord>;

/**
 * Why a workspace has no artifact store. Paseo answered in each case; a lookup that failed or
 * timed out is an error instead.
 * - no-workspace: Paseo doesn't list the workspace for plugins (standalone, archived or removed).
 * - no-project: the workspace belongs to no project.
 * - project-gone: Paseo no longer lists the workspace's project.
 * - invalid-project: the project has no usable key or root folder.
 */
export const unavailableReason = z.enum(["no-workspace", "no-project", "project-gone", "invalid-project"]);
export type UnavailableReason = z.infer<typeof unavailableReason>;

/** What to tell the user or an agent about a workspace without an artifact store. */
export function unavailableMessage(reason: UnavailableReason): string {
  switch (reason) {
    case "no-workspace":
      return (
        "Paseo doesn't list this workspace for plugins. It may be a workspace without a project, " +
        "or it was archived or removed. Artifacts belong to a project, so there are none here."
      );
    case "no-project":
      return "This workspace has no project. Artifacts are kept per project, so there are none here.";
    case "project-gone":
      return "Paseo no longer lists this workspace's project, so its artifacts can't be reached from here.";
    case "invalid-project":
      return (
        "Paseo reports no usable key or root folder for this workspace's project, so artifacts are " +
        "off here to keep projects apart."
      );
  }
}

export const listArtifactsRpc = defineRpc({
  name: "artifacts.list",
  input: z.object({ workspaceId }),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"),
      projectName: z.string(),
      storeDir: z.string(),
      artifacts: z.array(artifactRecord),
      removed: z.array(removedArtifactRecord),
    }),
    z.object({ status: z.literal("unavailable"), reason: unavailableReason, message: z.string() }),
  ]),
});

export const previewArtifactRpc = defineRpc({
  name: "artifacts.preview",
  input: z.object({ workspaceId, id: artifactId }),
  output: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("text"), text: z.string(), truncated: z.boolean() }),
    z.object({ kind: z.literal("markdown"), text: z.string(), truncated: z.boolean() }),
    z.object({ kind: z.literal("image"), mime: z.string(), base64: z.string() }),
    z.object({ kind: z.literal("unavailable"), reason: z.string() }),
  ]),
});

export const openArtifactRpc = defineRpc({
  name: "artifacts.open",
  input: z.object({ workspaceId, id: artifactId, action: z.enum(["open", "reveal"]) }),
  output: z.object({ path: z.string() }),
});

export const deleteArtifactRpc = defineRpc({
  name: "artifacts.delete",
  input: z.object({ workspaceId, id: artifactId }),
  output: z.object({ deleted: z.boolean() }),
});

export const restoreArtifactRpc = defineRpc({
  name: "artifacts.restore",
  input: z.object({ workspaceId, id: artifactId }),
  /**
   * restored: back in the list. gone: not in Recently removed any more (restored already, or
   * expired). file-missing: its file was deleted. already-live: an artifact with this id is listed.
   */
  output: z.object({ status: z.enum(["restored", "gone", "file-missing", "already-live"]) }),
});

export const watchArtifactsSubscription = defineSubscription({
  name: "artifacts.watch",
  input: z.object({ workspaceId }),
  event: z.object({ type: z.literal("changed") }),
});

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx"]);
const TEXT_EXTENSIONS = new Set([
  "txt", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "htm", "log",
  "ini", "sql", "svg", "py", "js", "ts", "tsx", "jsx", "sh", "rs", "go", "java", "rb", "css",
]);
const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
const OTHER_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
};

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

export function classifyFilename(filename: string): { kind: ArtifactKind; mime: string } {
  const ext = extensionOf(filename);
  if (MARKDOWN_EXTENSIONS.has(ext)) return { kind: "markdown", mime: "text/markdown" };
  if (IMAGE_MIME[ext]) return { kind: "image", mime: IMAGE_MIME[ext] };
  if (TEXT_EXTENSIONS.has(ext)) return { kind: "text", mime: OTHER_MIME[ext] ?? "text/plain" };
  return { kind: "binary", mime: OTHER_MIME[ext] ?? "application/octet-stream" };
}

/**
 * The instruction appended to agent sessions, also offered for copying in the panel.
 * Without `canRemove` it is the same text as before artifacts_remove existed.
 */
export function outputInstructions(options: { canRemove?: boolean } = {}): string {
  const lines = [
    "Project artifacts: always save every standalone deliverable you give me (research notes, a report,",
    "a written summary I asked for, an image, a chart, a spreadsheet, a PDF) with the artifacts_save tool,",
    "without being asked, so it shows up in the Artifacts tab, shared by every workspace of this project.",
    "Don't save source code, tests, project docs, or progress and status updates about the work itself;",
    "keep code and docs in the repository as usual.",
    "Pass `content` for Markdown or text, or `path` for a file you already generated.",
    "The tool may be listed with a prefix (for example from Paseo's MCP server), and you may need to",
    "look it up by name before you first use it.",
    "Use artifacts_list and artifacts_read to find and reuse deliverables from other agents in this project.",
  ];
  if (options.canRemove) {
    lines.push(
      "When an artifact is no longer needed (one you saved only for temporary work, or an outdated",
      "copy or duplicate), remove it with artifacts_remove. Leave other agents' artifacts alone unless",
      "I ask or a newer version clearly replaces them.",
    );
  }
  return lines.join(" ");
}
