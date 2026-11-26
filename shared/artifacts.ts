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

export const listArtifactsRpc = defineRpc({
  name: "artifacts.list",
  input: z.object({ workspaceId }),
  output: z.object({
    projectName: z.string(),
    storeDir: z.string(),
    artifacts: z.array(artifactRecord),
  }),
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

/** Instructions for agents that can't receive the appended system prompt. */
export function outputInstructions(): string {
  return [
    "Project artifacts: always save every standalone deliverable you give me (research notes, a report,",
    "a written summary I asked for, an image, a chart, a spreadsheet, a PDF) with the artifacts_save tool,",
    "without being asked, so it shows up in the Artifacts tab, shared by every workspace of this project.",
    "Don't save source code, tests, project docs, or progress and status updates about the work itself;",
    "keep code and docs in the repository as usual.",
    "Pass `content` for Markdown or text, or `path` for a file you already generated.",
    "The tool may be listed with a prefix (for example from Paseo's MCP server), and you may need to",
    "look it up by name before you first use it.",
    "Use artifacts_list and artifacts_read to find and reuse deliverables from other agents in this project.",
  ].join(" ");
}
