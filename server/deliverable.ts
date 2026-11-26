// Decides if an agent's final reply is a standalone document worth keeping as an artifact.
// No imports on purpose: the rule can be tested offline against saved timelines.

/** The parts of a Paseo timeline item that this module reads. */
export interface TurnItem {
  type: string;
  text?: unknown;
  messageId?: unknown;
  detail?: unknown;
}

export interface DeliverableVerdict {
  accept: boolean;
  /** Short reason, for logs and offline checks. */
  reason: string;
}

/** Shorter replies are answers or reports, not documents. Counted outside code blocks, see textLength. */
const MIN_PROSE_LENGTH = 2000;
const MIN_SECTIONS = 3;
/** A reply whose first line is an H1 title reads as a document sooner: a short write-up counts. */
const MIN_TITLED_PROSE_LENGTH = 500;
const MIN_TITLED_SECTIONS = 2;
/** Share of the text inside fenced code blocks. Above this it's a log or code dump. */
const MAX_CODE_SHARE = 0.4;
/** Inline code spans and file paths per 100 words. Above this it's about code. */
const MAX_CODE_REFS_PER_100_WORDS = 8;
/** "I" per 100 words, English only. Work reports talk about what the agent did. */
const MAX_FIRST_PERSON_PER_100_WORDS = 2;
/** Share of sentences that are questions. Above this the reply asks rather than delivers. */
const MAX_QUESTION_SHARE = 0.25;
/** Common English words per 100 words. Normal English prose has well over 15. */
const MIN_ENGLISH_STOPWORDS_PER_100_WORDS = 8;

/** Tool calls that change files for sure. A turn with them is coding work, whatever the reply says. */
const FILE_CHANGE_DETAILS = new Set(["edit", "write"]);
/** Tool calls that only look things up. A reply without a title counts only after these. */
const LOOKUP_DETAILS = new Set(["read", "search", "fetch", "plain_text", "plan"]);
/** Shell commands that write: redirects, in-place edits, git changes, file moves, package installs. */
const SHELL_WRITES = [
  /(?:^|[\s;|&(])(?:[0-9]?>>?|&>>?)[ \t]*(?![&0-9=]|\/dev\/null\b)[^\s;|&)]/,
  /\btee\b/,
  /\bsed\s+(?:-[a-zA-Z]*i|--in-place)/,
  /\bperl\s+-[a-zA-Z]*i/,
  /\bapply_patch\b/,
  /\bgit\s+(?:commit|apply|am|checkout|switch|restore|reset|merge|rebase|cherry-pick|stash|mv|rm)\b/,
  /(?:^|[\s;|&(])(?:mv|cp|rm|mkdir|touch|ln|install)\s/,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall)\b/,
  /\bpip3?\s+install\b/,
  /\b(?:apt|apt-get|dnf|brew|cargo|gem)\s+install\b/,
  /\bgo\s+(?:install|get)\b/,
  /\bpacman\s+-S/,
];

const ATX_HEADING = /^#{1,3}\s+\S/;
const ATX_TITLE = /^#\s+\S/;
const SETEXT_TITLE = /^=+\s*$/;
const SETEXT_SECTION = /^-+\s*$/;
/** A whole line in bold, used as a section title: "**Risks**" or "**Risks:**". */
const BOLD_LINE = /^(?:\*\*[^*\n]{2,100}\*\*|__[^_\n]{2,100}__):?$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
/** The daemon's marker at the end of a reply it had to cut. */
const DAEMON_CUT = /…\[truncated(?: [\d.]+ (?:B|KB|MB))?\]\s*$/;

const ENGLISH_STOPWORDS = new Set([
  "the", "and", "of", "is", "that", "it", "for", "with", "are", "this",
  "be", "was", "not", "you", "from", "have", "which", "but", "or", "as",
]);
/** Section names of a work report, not of a document. English only. */
const REPORT_HEADING =
  /^(what (i|we) (did|changed|fixed)|what changed|changes( made)?|files changed|changed files|summary of changes|verification|verified|how i tested|tests?( run| results)?|test results|commits?|done|status|progress)\b/i;
/** First prose line of a work report: "Done.", "Fixed ...", "I've updated ...". English only. */
const REPORT_OPENING =
  /^(done\b|fixed\b|all (done|set)\b|i('ve| have)? (just )?(fixed|changed|updated|added|removed|implemented|built|installed|pushed|committed|merged|ran|deployed|refactored|renamed|moved|deleted|cleaned)\b)/i;
const FIRST_PERSON = /^I(?:['’](?:m|ve|ll|d))?$/;
const INLINE_CODE = /`[^`\n]{1,500}`/g;
// Bounded on purpose: unbounded runs made these scans quadratic on long hyphen or slash runs.
const FILE_PATH =
  /(?:^|[\s(])(?:~|\.{1,2})?\/[\w.-]{1,100}\/[\w./-]{1,200}|\b[\w-]{1,80}\.(?:ts|tsx|js|jsx|go|py|kt|rs|java|rb|c|h|cpp|cs|swift|sh|json|ya?ml|toml)(?::\d+)?\b/g;
/** Scripts with no spaces between words, where one character carries more than a Latin letter. */
const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL = /\p{Script=Hangul}/u;

/** Things that look like credentials. A reply with one of them is not copied anywhere. */
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{4,}|ghp_[A-Za-z0-9]{20,}|gh[ousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/,
  /\b[\w.-]{0,40}(?:password|passwd|secret|token|api[_-]?key)[\w.-]{0,40}["']?\s*[:=]\s*["']?[^\s"'`,;]{12,}/i,
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,100}:[^\s@/]{3,100}@/i,
];

/**
 * "yes": the call changed files (edit, write, or a shell command that writes).
 * "maybe": it might have (other shell commands, helpers, tools the provider doesn't describe).
 * "no": a lookup, or not a tool call.
 */
function isFileChange(item: TurnItem): "yes" | "maybe" | "no" {
  if (item.type !== "tool_call") return "no";
  const detail = (item.detail && typeof item.detail === "object" ? item.detail : {}) as {
    type?: unknown;
    command?: unknown;
  };
  if (typeof detail.type !== "string") return "maybe";
  if (FILE_CHANGE_DETAILS.has(detail.type)) return "yes";
  if (detail.type === "shell" && typeof detail.command === "string") {
    if (SHELL_WRITES.some((pattern) => pattern.test(detail.command as string))) return "yes";
  }
  return LOOKUP_DETAILS.has(detail.type) ? "no" : "maybe";
}

function stripDaemonCut(text: string): string {
  return text.replace(DAEMON_CUT, "");
}

/**
 * The reply the user reads at the end: assistant text after the turn's last tool call or user
 * message. Rows of one message (same messageId) are joined as they are; separate messages get a
 * blank line between them.
 */
export function finalReplyText(items: readonly TurnItem[]): string {
  let start = 0;
  items.forEach((item, index) => {
    if (item.type === "tool_call" || item.type === "user_message") start = index + 1;
  });
  const messages: string[] = [];
  let lastId: unknown;
  for (const item of items.slice(start)) {
    if (item.type !== "assistant_message" || typeof item.text !== "string") continue;
    const id = item.messageId;
    if (messages.length > 0 && id !== undefined && id === lastId) {
      messages[messages.length - 1] += stripDaemonCut(item.text);
    } else {
      messages.push(stripDaemonCut(item.text));
    }
    lastId = id;
  }
  return messages
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join("\n\n");
}

/** Splits text into lines outside fenced code blocks, and counts the characters inside them. */
function splitFences(text: string): { prose: string[]; codeChars: number } {
  const prose: string[] = [];
  let codeChars = 0;
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (fence === null) {
      if (match) fence = match[1];
      else prose.push(line);
      continue;
    }
    if (match && match[1][0] === fence[0] && match[1].length >= fence.length && line.trim() === match[1]) {
      fence = null;
    } else {
      codeChars += line.length + 1;
    }
  }
  return { prose, codeChars };
}

interface Heading {
  text: string;
  title: boolean;
  /** A whole bold line rather than a Markdown heading. */
  bold: boolean;
  /** Index among non-empty prose lines. */
  line: number;
}

/** ATX headings (# to ###), setext headings, and whole bold lines, outside code blocks. */
function findHeadings(prose: string[]): { headings: Heading[]; lines: string[] } {
  const lines: string[] = [];
  const headings: Heading[] = [];
  for (let i = 0; i < prose.length; i++) {
    const line = prose[i].trim();
    if (line.length === 0) continue;
    const next = (prose[i + 1] ?? "").trim();
    const index = lines.length;
    if (ATX_HEADING.test(line)) {
      headings.push({ text: line.replace(/^#+\s*/, ""), title: ATX_TITLE.test(line), bold: false, line: index });
    } else if (
      line.length <= 120 &&
      (SETEXT_TITLE.test(next) || SETEXT_SECTION.test(next)) &&
      !/^[-*+>|]/.test(line)
    ) {
      headings.push({ text: line, title: SETEXT_TITLE.test(next), bold: false, line: index });
      lines.push(line);
      i++;
      continue;
    } else if (BOLD_LINE.test(line)) {
      headings.push({ text: line.replace(/^[*_]+|[*_:]+$/g, ""), title: false, bold: true, line: index });
    }
    lines.push(line);
  }
  return { headings, lines };
}

/** Character count where Chinese and Japanese characters count 3 and Korean syllables 2. */
function textLength(text: string): number {
  let length = 0;
  for (const char of text.replace(/\s+/g, " ").trim()) {
    length += WIDE_CHAR.test(char) ? 3 : HANGUL.test(char) ? 2 : 1;
  }
  return length;
}

function wordsOf(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
    const words: string[] = [];
    for (const part of segmenter.segment(text)) if (part.isWordLike) words.push(part.segment);
    return words;
  }
  return text.match(/\p{L}[\p{L}'’]*/gu) ?? [];
}

function per100(count: number, words: number): number {
  return (100 * count) / Math.max(words, 1);
}

/** Replies with credentials stay in the chat. */
export function looksLikeSecret(text: string): boolean {
  return SECRETS.some((pattern) => pattern.test(text));
}

/**
 * Strict on purpose: a false save clutters the user's tab and spreads the text to other agents.
 * Accepts a reply shaped like a document: enough prose and at least three section titles, or a
 * shorter reply that opens with an H1 and has two sections under it. A reply
 * that doesn't open with a title needs three Markdown headings and a turn that only looked things up.
 * Rejects coding and status reports, questions, and replies with credentials.
 */
export function deliverableVerdict(text: string, turnItems: readonly TurnItem[]): DeliverableVerdict {
  const reject = (reason: string): DeliverableVerdict => ({ accept: false, reason });
  const changes = turnItems.map(isFileChange);
  if (changes.includes("yes")) return reject("turn changed files");
  if (looksLikeSecret(text)) return reject("looks like it contains a secret");

  const { prose, codeChars } = splitFences(text);
  const proseText = prose.join("\n");
  const length = textLength(proseText);
  const { headings, lines } = findHeadings(prose);
  // Opens with an H1: a shorter write-up with two sections under the title is enough.
  if (headings[0]?.line === 0 && headings[0].title) {
    if (length < MIN_TITLED_PROSE_LENGTH) return reject(`prose too short for a titled reply (${length})`);
    if (headings.length - 1 < MIN_TITLED_SECTIONS) return reject(`only ${headings.length - 1} sections under the title`);
  } else {
    if (length < MIN_PROSE_LENGTH) return reject(`prose too short (${length})`);
    if (headings.length < MIN_SECTIONS) return reject(`only ${headings.length} section titles`);
  }
  if (codeChars / Math.max(text.length, 1) > MAX_CODE_SHARE) return reject("mostly code blocks");
  // A reply that opens with a title is shaped like a document. One that opens with a sentence is
  // usually a chat answer with sections, so it needs real Markdown headings and a lookup-only turn.
  const titled = headings[0]?.line === 0 || headings.some((heading) => heading.title);
  if (!titled) {
    if (changes.includes("maybe")) return reject("no title, and the turn used tools that may change files");
    const sections = headings.filter((heading) => !heading.bold).length;
    if (sections < MIN_SECTIONS) return reject(`no title, and only ${sections} Markdown headings`);
  }

  const words = wordsOf(proseText);
  const stopwords = words.filter((word) => ENGLISH_STOPWORDS.has(word.toLowerCase())).length;
  if (per100(stopwords, words.length) >= MIN_ENGLISH_STOPWORDS_PER_100_WORDS) {
    const reportHeading = headings.find((heading) => REPORT_HEADING.test(heading.text));
    if (reportHeading) return reject(`work report heading: ${reportHeading.text}`);
    const opening = lines.find((_, index) => !headings.some((heading) => heading.line === index)) ?? "";
    if (REPORT_OPENING.test(opening.replace(/^[*_\s]+/, ""))) return reject("opens like a work report");
    const firstPerson = words.filter((word) => FIRST_PERSON.test(word)).length;
    if (per100(firstPerson, words.length) > MAX_FIRST_PERSON_PER_100_WORDS) {
      return reject("reads like a first-person work report");
    }
  }

  const codeRefs = (proseText.match(INLINE_CODE) ?? []).length + (proseText.match(FILE_PATH) ?? []).length;
  if (per100(codeRefs, words.length) > MAX_CODE_REFS_PER_100_WORDS) return reject("full of code references");

  const sentenceEnds = proseText.match(/[.!?](?=\s|$)|[。！？]/g) ?? [];
  const questions = sentenceEnds.filter((end) => end === "?" || end === "？").length;
  if (questions / Math.max(sentenceEnds.length, 1) > MAX_QUESTION_SHARE) return reject("mostly questions");

  return { accept: true, reason: "document" };
}

export function looksLikeDeliverable(text: string, turnItems: readonly TurnItem[]): boolean {
  return deliverableVerdict(text, turnItems).accept;
}

/** Title from the first H1, else the first section title, else the first line. Plain text, at most 120 chars. */
export function deliverableTitle(text: string): string {
  const { headings, lines } = findHeadings(splitFences(text).prose);
  const raw = headings.find((heading) => heading.title)?.text ?? headings[0]?.text ?? lines[0] ?? "";
  const plain = raw
    .replace(/^#+\s*/, "")
    .replace(/[*_`]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length === 0) return "Agent reply";
  return plain.length > 120 ? `${plain.slice(0, 117).trimEnd()}...` : plain;
}

/**
 * Cuts text to at most maxBytes of UTF-8 and appends the note. A cut inside a code block closes
 * the block first, so the note isn't shown as code.
 */
export function capText(text: string, maxBytes: number, note: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const room = maxBytes - Buffer.byteLength(note, "utf8") - 16;
  // Cutting the buffer can split a character; the decoder turns that into U+FFFD, which we drop.
  let head = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "");
  let fence: string | null = null;
  for (const line of head.split("\n")) {
    const match = FENCE.exec(line);
    if (!match) continue;
    if (fence === null) fence = match[1];
    else if (match[1][0] === fence[0] && match[1].length >= fence.length && line.trim() === match[1]) fence = null;
  }
  if (fence !== null) head += `\n${fence}`;
  return `${head}${note}`;
}
