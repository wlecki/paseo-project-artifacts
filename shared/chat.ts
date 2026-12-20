import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ARTIFACT_ID_PATTERN, WORKSPACE_ID_PATTERN } from "./artifacts";

/** Maximum UTF-8 bytes quoted from a selection or full artifact. */
export const CHAT_TEXT_MAX_BYTES = 100 * 1024;

/** Returns the stored path of an artifact and, for Markdown and text, its content up to a cap. */
export const chatTextRpc = defineRpc({
  name: "artifacts.chat-text",
  input: z.object({
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    id: z.string().regex(ARTIFACT_ID_PATTERN),
    withText: z.boolean(),
  }),
  output: z.object({
    path: z.string(),
    /** Null for images and other binary files, or when withText is false. */
    text: z.string().nullable(),
    truncated: z.boolean(),
  }),
});

interface ArtifactRef {
  id: string;
  title: string;
  filename: string;
}

/** One line an agent can act on: what the artifact is and where it is stored. */
export function referenceLine(record: ArtifactRef, path: string): string {
  return `Project artifact "${record.title}" (${record.id}, ${record.filename}), stored at ${path}. Read it with artifacts_read.`;
}

/** Quotes text as a Markdown blockquote. Empty lines become ">". */
export function asBlockquote(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  // A loop, not /\n+$/: that regex is slow on a long run of newlines in the middle of the text.
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === "\n") end -= 1;
  const lines = normalized.slice(0, end).split("\n");
  return lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n");
}

/** A heading line and the content as a blockquote. A cut text ends with a note and the reference. */
export function fullTextBlock(
  record: ArtifactRef,
  path: string,
  text: string,
  truncated: boolean,
  capLabel = "100 KB",
): string {
  const parts = [`From project artifact "${record.title}":`, asBlockquote(text)];
  let block = parts.join("\n");
  if (truncated) {
    block += `\n\nOnly the first ${capLabel} is quoted above. ${referenceLine(record, path)}`;
  }
  return block;
}

/** Quote up to 100 KB of UTF-8 text and keep the first line's indentation. */
export function selectionBlock(title: string, text: string): string {
  const clean = text.trimEnd().replace(/^\s*[\r\n]/, "");
  let bytes = 0;
  let end = 0;
  for (const char of clean) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes > CHAT_TEXT_MAX_BYTES) break;
    end += char.length;
  }
  const quote = asBlockquote(clean.slice(0, end).trimEnd());
  const note = end < clean.length ? `\n\nOnly the first ${CHAT_TEXT_MAX_BYTES / 1024} KB of the selection is quoted.` : "";
  return `From project artifact "${title}":\n${quote}${note}`;
}

/** What to put before a new block so it starts after a blank line. */
export function blockSeparator(prompt: string): string {
  if (prompt.trim() === "") return "";
  // Count the line breaks in the trailing whitespace.
  let breaks = 0;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const char = prompt[i];
    if (char === "\n") breaks += 1;
    else if (char !== " " && char !== "\t" && char !== "\r") break;
  }
  if (breaks >= 2) return "";
  if (breaks === 1) return "\n";
  return "\n\n";
}
