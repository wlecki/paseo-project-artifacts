import type { ArtifactRecord } from "../shared/artifacts";

/** Text of a Markdown or text artifact an attachment carries at most. */
export const ATTACH_TEXT_MAX_BYTES = 20 * 1024;

/**
 * Decodes at most maxBytes of UTF-8 without splitting a character. When the buffer is longer,
 * the cut moves back to the last line break in the second half of the text, if there is one.
 */
export function cutUtf8(buffer: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buffer.length <= maxBytes) return { text: buffer.toString("utf8"), truncated: false };
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a character start.
  // A character has at most 3 of them; more means the file isn't valid UTF-8 anyway.
  for (let steps = 0; steps < 3 && end > 0 && (buffer[end] & 0xc0) === 0x80; steps += 1) end -= 1;
  let text = buffer.subarray(0, end).toString("utf8");
  const lastBreak = text.lastIndexOf("\n");
  if (lastBreak >= text.length / 2) text = text.slice(0, lastBreak + 1);
  return { text, truncated: true };
}

const FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

/** Adds a closing fence when the text ends inside a Markdown code block. */
export function closeOpenFence(text: string): string {
  let open: { indent: string; marker: string } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = FENCE.exec(line);
    if (!match) continue;
    const [, indent, marker, rest] = match;
    if (open === null) {
      // A backtick fence's info string can't contain backticks.
      if (marker[0] === "`" && rest.includes("`")) continue;
      open = { indent, marker };
    } else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && rest.trim() === "") {
      open = null;
    }
  }
  if (open === null) return text;
  // Same indent as the opening fence, so a fence inside a list item closes inside it.
  return `${text.trimEnd()}\n${open.indent}${open.marker}\n`;
}

export type SnapshotContent =
  | { state: "text"; text: string; truncated: boolean }
  /** Left out to keep the search response small. */
  | { state: "omitted" }
  | { state: "unreadable" };

export interface AttachmentTextInput {
  record: ArtifactRecord;
  projectName: string;
  path: string;
  /** Only used for Markdown and text. */
  content: SnapshotContent;
}

/** The snapshot an attached artifact sends to the agent. */
export function attachmentText({ record, projectName, path, content }: AttachmentTextInput): string {
  const header = [
    `Project artifact: ${record.title}`,
    `Project: ${projectName}`,
    `Kind: ${record.kind} (${record.filename})`,
    `Stored at: ${path}`,
  ];
  if (record.description) header.push(`Description: ${record.description}`);
  const head = header.join("\n");
  if (record.kind !== "markdown" && record.kind !== "text") {
    return `${head}\n\nThis is a file, not text. You can open it from the path above.`;
  }
  if (content.state === "unreadable") {
    return `${head}\n\nThe content could not be read. You can open the file from the path above.`;
  }
  if (content.state === "omitted") {
    return (
      `${head}\n\nThe content isn't included. Read it from the path above,` +
      ` or with artifacts_read (id ${record.id}) from an agent in the same project.`
    );
  }
  let body = content.text.trimEnd();
  if (content.truncated) {
    body = closeOpenFence(body).trimEnd();
    body +=
      `\n\n[Cut at ${ATTACH_TEXT_MAX_BYTES / 1024} KB. Read the rest from the path above,` +
      ` or with artifacts_read (id ${record.id}) from an agent in the same project.]`;
  }
  return `${head}\n\n${body}\n`;
}
