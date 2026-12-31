import { createHash } from "node:crypto";
import type { PluginHookContext, PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import { WORKSPACE_ID_PATTERN, type ArtifactRecord } from "../shared/artifacts";
import { capText, deliverableTitle, deliverableVerdict, finalReplyText, type TurnItem } from "./deliverable";
import { ProjectUnavailableError, resolveIdentity, resolveProject, withTimeout } from "./project";
import { settings } from "./settings";
import { artifactFilePath, listWithRemoved, readPrefix, saveArtifact, slugify } from "./store";
import { forgetTurn, lastToolSave, noteTurnStart } from "./tools";

type TurnEvent = PluginHookPayload<"agent.turn.after">;
type Paseo = PluginHookContext["paseo"];
type TimelinePage = Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["timeline"]["refetch"]>>;

const MAX_CAPTURE_BYTES = 200 * 1024;
const CUT_NOTE = "\n\n[Cut at 200 KB. The full reply is in the agent's chat.]\n";
const READ_TIMEOUT_MS = 10_000;
/** Bound the page walk and the rows we keep. Older hosts can send a whole turn at once. */
const MAX_PAGES = 16;
const MAX_ROWS = MAX_PAGES * 200;
/** A tool save this long before the turn's first row still counts for the turn. */
const SAVE_SLACK_MS = 1000;
/** Recent Markdown and text artifacts compared against a new reply. */
const DEDUPE_WINDOW = 50;
/** Hashes of recent captures per project, so the same reply isn't saved twice. */
const RECENT_LIMIT = 200;
const recent = new Map<string, Set<string>>();

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function remember(slug: string, hash: string): void {
  let hashes = recent.get(slug);
  if (!hashes) {
    hashes = new Set();
    recent.set(slug, hashes);
  }
  hashes.add(hash);
  if (hashes.size > RECENT_LIMIT) hashes.delete(hashes.values().next().value as string);
}

/** Replies shorter than this are chat, and skipping them isn't worth a log line. */
const LOG_SKIPS_FROM_CHARS = 400;

function skip(agentId: string, reason: string, reply?: string): void {
  if (reply === undefined || reply.length < LOG_SKIPS_FROM_CHARS) return;
  console.log(`[artifacts] reply of agent ${agentId} not saved: ${reason}`);
}

/** Walk back past newer turns. Even with wholeTurns, a page can stop mid-turn. */
async function readTurn(paseo: Paseo, agentId: string, turnId: string, signal: AbortSignal) {
  const timeline = paseo.agents.ref(agentId).timeline;
  const deadline = Date.now() + READ_TIMEOUT_MS;
  const entries: TimelinePage["entries"] = [];
  let cursor: TimelinePage["startCursor"] = null;
  let rows = 0;
  for (let count = 0; count < MAX_PAGES; count++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal.aborted) return [];
    const page: TimelinePage = await withTimeout(
      timeline.refetch({
        ...(cursor ? { direction: "before", cursor } : { direction: "tail" }),
        limit: 1,
        wholeTurns: true,
      }),
      remaining,
      "timeline read",
    );
    rows += page.entries.length;
    if (signal.aborted || rows > MAX_ROWS || !page.entries.length || page.agentId !== agentId) return [];
    if (page.error || page.reset || page.gap || page.staleCursor || (!cursor && page.hasNewer)) return [];

    const next = page.startCursor;
    if (cursor && page.epoch !== cursor.epoch) return [];
    if (typeof page.hasOlder !== "boolean" || (page.hasOlder && !next)) return [];
    if (next) {
      if (!next.epoch || next.epoch !== page.epoch || !Number.isSafeInteger(next.seq) || next.seq <= 0) return [];
      if (next.seq !== page.entries[0].seqStart || (cursor && next.seq >= cursor.seq)) return [];
    }

    let reachedStart = false;
    let before = cursor?.seq ?? Infinity;
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const entry = page.entries[i];
      if (!Number.isSafeInteger(entry.seqStart) || entry.seqStart <= 0 || entry.seqStart >= before) return [];
      before = entry.seqStart;
      if (entry.turnId === turnId) {
        if (reachedStart) return [];
        entries.push(entry);
      } else if (!entry.turnId && !reachedStart) {
        // A notice can sit between two rows of the same turn.
        if (entry.item.type !== "notification") return [];
      } else if (entries.length) {
        reachedStart = true;
      }
    }
    if (reachedStart || !page.hasOlder) return entries.reverse();
    cursor = next;
  }
  // We couldn't verify the start of the turn. An earlier edit could rule out capture.
  return [];
}

/** A recent Markdown or text artifact with the same text, whoever saved it. */
async function findSameText(slug: string, records: ArtifactRecord[], text: string): Promise<ArtifactRecord | null> {
  const wanted = normalize(text);
  const bytes = Buffer.byteLength(text, "utf8");
  const candidates = records
    .filter((record) => record.kind === "markdown" || record.kind === "text")
    .slice(0, DEDUPE_WINDOW)
    .filter((record) => record.size >= bytes * 0.8 && record.size <= bytes * 1.25);
  for (const record of candidates) {
    const stored = await readPrefix(artifactFilePath(slug, record), MAX_CAPTURE_BYTES * 2).catch(() => null);
    if (stored && !stored.truncated && normalize(stored.buffer.toString("utf8")) === wanted) return record;
  }
  return null;
}

/** Latin titles become a slug. Others would all slug to "artifact", so they get the date instead. */
function filenameFor(title: string): string {
  const slug = slugify(title);
  return /[a-z0-9]/i.test(title) && slug !== "artifact" ? `${slug}.md` : `reply-${new Date().toISOString().slice(0, 10)}.md`;
}

async function captureTurn(event: TurnEvent, { paseo, signal }: PluginHookContext): Promise<void> {
  const { agent, turnId, outcome } = event;
  if (!settings().captureAnswers) return;
  if (outcome.kind !== "completed" || turnId === null) return;
  // A child agent's reply goes to its parent, not to the user. Background agents are helpers.
  if (agent.background || agent.parentAgentId !== null) return;
  const workspaceId = agent.workspaceId;
  if (!workspaceId || !WORKSPACE_ID_PATTERN.test(workspaceId)) return;
  // No project means nowhere to save. Checked before the timeline read, from the shared cache.
  try {
    await resolveIdentity(paseo, workspaceId);
  } catch (error) {
    if (error instanceof ProjectUnavailableError) return;
    throw error;
  }

  const entries = await readTurn(paseo, agent.id, turnId, signal);
  if (entries.length === 0) return;
  const items: TurnItem[] = entries.map((entry) => entry.item);
  const reply = finalReplyText(items);
  if (!reply) return;

  // The agent already saved something with the tool in this turn, so it chose what to keep.
  // The turn id is the main signal; the time check covers a save made before turn.before arrived.
  const save = lastToolSave(agent.id);
  if (save) {
    const turnStart = entries.reduce((first, entry) => Math.min(first, Date.parse(entry.timestamp)), Infinity);
    if (save.turnId === turnId || save.turnId === null || !(save.at < turnStart - SAVE_SLACK_MS)) {
      return skip(agent.id, "the agent saved an artifact in this turn", reply);
    }
  }

  const text = capText(`${reply}\n`, MAX_CAPTURE_BYTES, CUT_NOTE);
  const verdict = deliverableVerdict(text, items);
  if (!verdict.accept) return skip(agent.id, verdict.reason, reply);

  let project;
  try {
    project = await resolveProject(paseo, workspaceId);
  } catch (error) {
    // The project went away while the turn was read.
    if (error instanceof ProjectUnavailableError) return skip(agent.id, error.reason, reply);
    throw error;
  }
  const hash = hashOf(normalize(text));
  if (recent.get(project.slug)?.has(hash)) return skip(agent.id, "same text saved before", reply);
  // Claim the hash before any await, so a second event for the same text can't save it too.
  remember(project.slug, hash);
  try {
    const { artifacts: records, removed } = await listWithRemoved(project.slug, project.owner);
    const same =
      (await findSameText(project.slug, records, text)) ?? (await findSameText(project.slug, removed, text));
    // An agent removed this text before, so it isn't wanted in the list again. Best effort: only
    // the newest DEDUPE_WINDOW text artifacts of each list are compared, and the in-memory hashes
    // can keep skipping a text until the plugin restarts, even after its removed copy expired.
    if (same) return skip(agent.id, `same text as artifact ${same.id}`, reply);
    const title = deliverableTitle(text);
    // A reprint of a document the agent revised keeps one record per title.
    const earlier = records.find(
      (record) => record.origin === "auto" && record.agentId === agent.id && record.title === title,
    );
    const record = await saveArtifact({
      storeKey: project.slug,
      title,
      description: "Saved automatically from the agent's reply",
      content: text,
      filename: earlier ? earlier.filename : filenameFor(title),
      replaceId: earlier?.id,
      // Another agent may have replaced it while the texts were compared: then save a new one.
      replaceIfUnchanged: earlier,
      agent: { id: agent.id, title: agent.title, provider: agent.provider },
      workspace: { id: workspaceId, name: project.workspaceName },
      origin: "auto",
      signal,
      owner: project.owner,
    });
    console.log(`[artifacts] saved reply of agent ${agent.id} as ${record.id}${earlier ? " (replaced)" : ""}`);
  } catch (error) {
    recent.get(project.slug)?.delete(hash);
    throw error;
  }
}

/**
 * Saves an agent's final reply as a Markdown artifact when it reads like a standalone document.
 * Off with the "captureAnswers" setting. Errors are logged and never reach the agent.
 */
export function registerCaptureHook(server: PluginServerContext): () => void {
  const removeBefore = server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    noteTurnStart(agent.id, turnId);
  });
  const removeAfter = server.addHook("agent.turn.after", async (event, context) => {
    try {
      await captureTurn(event, context);
    } catch (error) {
      console.error("[artifacts] could not capture an agent reply", error);
    } finally {
      forgetTurn(event.agent.id, event.turnId);
    }
  });
  return () => {
    removeBefore();
    removeAfter();
  };
}
