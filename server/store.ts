import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  ARTIFACT_ID_PATTERN,
  REMOVED_RETENTION_DAYS,
  artifactRecord,
  classifyFilename,
  removedArtifactRecord,
  type ArtifactRecord,
  type RemovedArtifactRecord,
} from "../shared/artifacts";

const PASEO_HOME = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
export const STORE_ROOT = path.join(PASEO_HOME, "plugin-data", "project-artifacts");
/** A project slug from slugFor (server/project.ts). */
const STORE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
const MAX_FILENAME_BYTES = 200;
const TEMP_DIR_PATTERN = /\.(staging|old)-[0-9a-f]+$/;
const REMOVED_RETENTION_MS = REMOVED_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** Longer than any Paseo project id. Mirrors the limit in server/project.ts. */
const MAX_PROJECT_ID_LENGTH = 4096;

const changes = new EventEmitter();
changes.setMaxListeners(0);
const locks = new Map<string, Promise<unknown>>();
const swept = new Set<string>();
/** Bumped each time a project's slug mapping changes, so a write can tell its slug went stale. */
const generations = new Map<string, number>();
/** The project-list answer (its request number) that set each project's current mapping. */
const mappingSeqs = new Map<string, number>();

/** The project's store moved to a new slug while a write waited for it. The caller can try again. */
export class StoreMovedError extends Error {
  constructor() {
    super("This project's artifact store moved to a new folder just now. Try again.");
    this.name = "StoreMovedError";
  }
}

/** Moving a project's store to its new key failed. The mapping stays, and the next call retries. */
export class StoreMoveFailedError extends Error {
  constructor(detail: string) {
    super(
      `Couldn't move this project's artifacts to its new project key (${detail}). ` +
        `Check that the plugin can write to ${STORE_ROOT}, then try again.`,
    );
    this.name = "StoreMoveFailedError";
  }
}


/** Which project a write is for, and the mapping it looked up. From followProjectSlug. */
export interface StoreOwner {
  projectId: string;
  generation: number;
}

export interface StoreTicket {
  slug: string;
  owner: StoreOwner;
}

function ticket(projectId: string, slug: string): StoreTicket {
  return { slug, owner: { projectId, generation: generations.get(projectId) ?? 0 } };
}

interface LoadedIndex {
  records: ArtifactRecord[];
  /** Entries this version can't parse. Written back as is, so a newer field doesn't get dropped. */
  unknown: unknown[];
  /** Artifacts an agent removed. Their files stay in files/ until they expire. */
  removed: RemovedArtifactRecord[];
  removedUnknown: unknown[];
}

function emptyIndex(): LoadedIndex {
  return { records: [], unknown: [], removed: [], removedUnknown: [] };
}

function assertStoreKey(storeKey: string): void {
  if (!STORE_KEY_PATTERN.test(storeKey) || storeKey === "." || storeKey === "..") {
    throw new Error(`Invalid artifact store key: ${storeKey}`);
  }
}

function assertProjectId(projectId: unknown): asserts projectId is string {
  if (
    typeof projectId !== "string" ||
    projectId.trim().length === 0 ||
    projectId.length > MAX_PROJECT_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(projectId)
  ) {
    throw new Error(`Invalid project id: ${JSON.stringify(projectId)}`);
  }
}

function assertArtifactId(id: string): void {
  if (!ARTIFACT_ID_PATTERN.test(id)) throw new Error(`Invalid artifact id: ${id}`);
}

export function storeDir(storeKey: string): string {
  assertStoreKey(storeKey);
  return path.join(STORE_ROOT, storeKey);
}

function filesDir(storeKey: string): string {
  return path.join(storeDir(storeKey), "files");
}

function indexPath(storeKey: string): string {
  return path.join(storeDir(storeKey), "index.json");
}

export function artifactFilePath(storeKey: string, record: ArtifactRecord): string {
  assertArtifactId(record.id);
  const dir = path.join(filesDir(storeKey), record.id);
  const file = path.join(dir, record.filename);
  if (path.dirname(file) !== dir) throw new Error("Artifact filename escapes its folder");
  return file;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/**
 * Runs index reads and writes one at a time per project inside this process. With an owner,
 * the call is refused before it touches anything when the project's store moved since its
 * lookup (even a read can sweep temp folders or rebuild a damaged index).
 */
function withLock<T>(storeKey: string, task: () => Promise<T>, owner?: StoreOwner): Promise<T> {
  assertStoreKey(storeKey);
  const previous = locks.get(storeKey) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      assertOwner(storeKey, owner);
      await sweepTempDirs(storeKey);
      return task();
    });
  locks.set(storeKey, next);
  void next
    .finally(() => {
      if (locks.get(storeKey) === next) locks.delete(storeKey);
    })
    .catch(() => undefined);
  return next;
}

/** withLock for a call made for a project: refused when the project's store moved since its lookup. */
function withOwnerLock<T>(storeKey: string, owner: StoreOwner | undefined, task: () => Promise<T>): Promise<T> {
  return withLock(storeKey, task, owner);
}

/** Removes staging and backup folders left behind by a crash or a killed plugin. */
async function sweepTempDirs(storeKey: string): Promise<void> {
  if (swept.has(storeKey)) return;
  swept.add(storeKey);
  let entries: string[];
  try {
    entries = await readdir(filesDir(storeKey));
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const match = TEMP_DIR_PATTERN.exec(entry);
    if (!match) continue;
    const full = path.join(filesDir(storeKey), entry);
    if (match[1] === "old") {
      // A crash between the two renames leaves only the backup. Put it back.
      const live = path.join(filesDir(storeKey), entry.slice(0, match.index));
      const restored = await rename(full, live).then(
        () => true,
        () => false,
      );
      if (restored) continue;
    }
    await rm(full, { recursive: true, force: true });
  }
}

/** Builds an index from files/ when index.json can't be read at all. */
async function rebuildFromFiles(storeKey: string): Promise<ArtifactRecord[]> {
  let ids: string[];
  try {
    ids = await readdir(filesDir(storeKey));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const records: ArtifactRecord[] = [];
  for (const id of ids) {
    if (!ARTIFACT_ID_PATTERN.test(id)) continue;
    const names = await readdir(path.join(filesDir(storeKey), id)).catch(() => [] as string[]);
    if (names.length !== 1) continue;
    const filename = names[0];
    const info = await stat(path.join(filesDir(storeKey), id, filename)).catch(() => null);
    if (!info?.isFile()) continue;
    const when = info.mtime.toISOString();
    records.push({
      id,
      title: filename,
      description: "Recovered after index.json was damaged",
      filename,
      ...classifyFilename(filename),
      size: info.size,
      createdAt: when,
      updatedAt: when,
      agentId: null,
      agentTitle: null,
      provider: null,
      workspaceId: null,
      workspaceName: null,
      sourcePath: null,
      origin: "tool",
    });
  }
  return records;
}

/** The artifact id of an index entry this version may not understand, or null. */
function entryId(entry: unknown): string | null {
  const id = entry && typeof entry === "object" ? (entry as Record<string, unknown>).id : undefined;
  return typeof id === "string" && ARTIFACT_ID_PATTERN.test(id) ? id : null;
}

/** Ids whose folders must stay: live artifacts and entries this version can't read. */
function keptIds(index: LoadedIndex): Set<string> {
  const ids = new Set(index.records.map((record) => record.id));
  for (const entry of [...index.unknown, ...index.removedUnknown]) {
    const id = entryId(entry);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * A write for a project goes only to the store its mapping still names. Call inside the lock:
 * a move holds the same lock, so the mapping can't change between this check and the write.
 */
function assertOwner(storeKey: string, owner: StoreOwner | undefined): void {
  if (!owner) return;
  const current = generations.get(owner.projectId) ?? 0;
  if (current !== owner.generation || projectSlugs?.get(owner.projectId) !== storeKey) throw new StoreMovedError();
}

async function loadIndex(storeKey: string): Promise<LoadedIndex> {
  let raw: string;
  try {
    raw = await readFile(indexPath(storeKey), "utf8");
  } catch (error) {
    if (isMissing(error)) return emptyIndex();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const document = parsed as { version?: unknown; artifacts?: unknown; removed?: unknown } | undefined;
  if (!document || typeof document !== "object" || !Array.isArray(document.artifacts)) {
    // Keep the damaged file for inspection and rebuild what we can from files/.
    const backup = `${indexPath(storeKey)}.corrupt-${Date.now()}`;
    await rename(indexPath(storeKey), backup);
    console.error(`[artifacts] index.json for ${storeKey} was unreadable, moved to ${backup}`);
    const records = await rebuildFromFiles(storeKey);
    const rebuilt = { ...emptyIndex(), records };
    await writeIndex(storeKey, rebuilt);
    return rebuilt;
  }
  if (document.version !== 1) {
    throw new Error(
      `index.json for this project has version ${String(document.version)}. Update the artifacts plugin.`,
    );
  }
  const index = emptyIndex();
  for (const entry of document.artifacts) {
    const result = artifactRecord.safeParse(entry);
    if (result.success) index.records.push(result.data);
    else index.unknown.push(entry);
  }
  // Older versions of the plugin don't write this list. They drop it, which leaves the removed
  // artifacts' folders unlisted on disk but keeps every live artifact.
  for (const entry of Array.isArray(document.removed) ? document.removed : []) {
    const result = removedArtifactRecord.safeParse(entry);
    // Without a readable removal time there is no expiry, so the entry is kept as is.
    if (result.success && Number.isFinite(Date.parse(result.data.removal.at))) index.removed.push(result.data);
    else index.removedUnknown.push(entry);
  }
  return index;
}

async function writeIndex(storeKey: string, index: LoadedIndex): Promise<void> {
  const target = indexPath(storeKey);
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const removed = [...index.removed, ...index.removedUnknown];
  const document = {
    version: 1,
    artifacts: [...index.records, ...index.unknown],
    // Only when there is something, so a store without removals looks as it always did.
    ...(removed.length > 0 ? { removed } : {}),
  };
  const body = `${JSON.stringify(document, null, 2)}\n`;
  await writeFileAtomically(temp, target, body);
}

function newArtifactId(): string {
  return `art_${Date.now().toString(36)}${randomBytes(5).toString("hex")}`;
}

function truncateToBytes(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

/** Keeps a plain file name: no folders, no control characters, no leading dots, extension kept. */
export function safeFilename(name: string, fallback: string): string {
  const base = path
    .basename(name.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*]/g, "-")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  if (base.length === 0) return fallback;
  if (Buffer.byteLength(base, "utf8") <= MAX_FILENAME_BYTES) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : "";
  const stem = ext ? base.slice(0, dot) : base;
  return truncateToBytes(stem, MAX_FILENAME_BYTES - Buffer.byteLength(ext, "utf8")) + ext;
}

export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug.length > 0 ? slug : "artifact";
}

const ANY_STORE = "*";

/** Calls the listener with the store key of every change, in any project. */
export function onAnyStoreChange(listener: (storeKey: string) => void): () => void {
  changes.on(ANY_STORE, listener);
  return () => changes.off(ANY_STORE, listener);
}

function emitChange(storeKey: string): void {
  changes.emit(ANY_STORE, storeKey);
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

// projects.json remembers the last slug of each Paseo projectId. Paseo rewrites a project's
// projectKey when its git remote changes (first push, repo rename), and the slug comes from
// that key. Without this the old folder would just look empty.
const PROJECTS_FILE = path.join(STORE_ROOT, "projects.json");
/**
 * The mapping in force. It always matches where the stores are on disk, so it changes as soon as
 * a store moved, even when projects.json couldn't be written yet. Replaced, never changed in place.
 */
let projectSlugs: Map<string, string> | null = null;
/** projects.json is behind projectSlugs. No mapping changes or tickets until it's written. */
let unsaved = false;
let projectSlugsLoad: Promise<Map<string, string>> | null = null;
let projectsLock: Promise<unknown> = Promise.resolve();

/** One read of projects.json for every caller, so a slow read can't replace a newer mapping. */
function loadProjectSlugs(): Promise<Map<string, string>> {
  if (projectSlugs) return Promise.resolve(projectSlugs);
  projectSlugsLoad ??= readProjectSlugs().then((map) => (projectSlugs ??= map));
  return projectSlugsLoad;
}

async function readProjectSlugs(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const doc = JSON.parse(await readFile(PROJECTS_FILE, "utf8")) as { projects?: Record<string, unknown> };
    for (const [projectId, slug] of Object.entries(doc.projects ?? {})) {
      if (typeof slug === "string" && STORE_KEY_PATTERN.test(slug) && slug !== "." && slug !== "..") {
        map.set(projectId, slug);
      }
    }
  } catch (error) {
    if (!isMissing(error)) console.error("[artifacts] projects.json unreadable, starting a new one", error);
  }
  return map;
}

async function saveProjectSlugs(map: Map<string, string>): Promise<void> {
  await mkdir(STORE_ROOT, { recursive: true });
  const temp = `${PROJECTS_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const body = `${JSON.stringify({ version: 1, projects: Object.fromEntries(map) }, null, 2)}\n`;
  await writeFileAtomically(temp, PROJECTS_FILE, body);
}

/** Writes and syncs a temp file, then renames it over the target. No temp file stays behind. */
async function writeFileAtomically(temp: string, target: string, body: string): Promise<void> {
  try {
    const handle = await open(temp, "w", 0o644);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

interface EntryGroup {
  records: ArtifactRecord[];
  removed: RemovedArtifactRecord[];
  unknown: unknown[];
  removedUnknown: unknown[];
}

function addGroup(index: LoadedIndex, group: EntryGroup): void {
  index.records.push(...group.records);
  index.removed.push(...group.removed);
  index.unknown.push(...group.unknown);
  index.removedUnknown.push(...group.removedUnknown);
}

/**
 * Moves one project's store to a new slug, merging when the target already exists. Entries
 * that share an id share a folder, so they move together or stay together. The old folder is
 * deleted only when nothing is left in it; otherwise it keeps an index of what stayed. A merge
 * that stopped halfway can run again: folders it already moved are recognized.
 */
async function moveStore(from: string, to: string): Promise<void> {
  await withLock(from, () =>
    withLock(to, async () => {
      if (!(await exists(storeDir(from)))) return;
      if (!(await exists(storeDir(to)))) {
        await rename(storeDir(from), storeDir(to));
        console.log(`[artifacts] project key changed, moved store ${from} to ${to}`);
        return;
      }
      const source = await loadIndex(from);
      const target = await loadIndex(to);
      const taken = new Set([
        ...target.records.map((record) => record.id),
        ...target.removed.map((record) => record.id),
        ...[...target.unknown, ...target.removedUnknown].map(entryId).filter((id) => id !== null),
      ]);
      const groups = new Map<string, EntryGroup>();
      const groupOf = (id: string): EntryGroup => {
        let group = groups.get(id);
        if (!group) {
          group = { records: [], removed: [], unknown: [], removedUnknown: [] };
          groups.set(id, group);
        }
        return group;
      };
      for (const record of source.records) groupOf(record.id).records.push(record);
      for (const record of source.removed) groupOf(record.id).removed.push(record);
      // An entry without a usable id has no folder, so it can go straight to the target. A merge
      // that stopped halfway may have copied it already.
      const copyOnce = (entry: unknown, into: unknown[]) => {
        const text = JSON.stringify(entry);
        if (!into.some((other) => JSON.stringify(other) === text)) into.push(entry);
      };
      for (const entry of source.unknown) {
        const id = entryId(entry);
        if (id) groupOf(id).unknown.push(entry);
        else copyOnce(entry, target.unknown);
      }
      for (const entry of source.removedUnknown) {
        const id = entryId(entry);
        if (id) groupOf(id).removedUnknown.push(entry);
        else copyOnce(entry, target.removedUnknown);
      }
      const left = emptyIndex();
      await mkdir(filesDir(to), { recursive: true });
      // The index is written after each group. A crash between a folder move and that write
      // leaves one folder that only the old index lists; the next run finds it gone from the old
      // store and lists it in the new one.
      for (const [id, group] of groups) {
        const fromDir = path.join(filesDir(from), id);
        const toDir = path.join(filesDir(to), id);
        if (taken.has(id)) {
          // Moved by an earlier merge that stopped before it cleaned up the old store.
          if (!(await exists(fromDir)) && (await exists(toDir))) continue;
          addGroup(left, group);
          continue;
        }
        if (await exists(fromDir)) await rename(fromDir, toDir);
        addGroup(target, group);
        taken.add(id);
        await writeIndex(to, target);
      }
      await writeIndex(to, target);
      const stray = (await readdir(filesDir(from)).catch(() => [] as string[])).filter(
        (name) => !TEMP_DIR_PATTERN.test(name),
      );
      const leftovers = [left.records, left.removed, left.unknown, left.removedUnknown].some((list) => list.length > 0);
      if (leftovers || stray.length > 0) {
        await writeIndex(from, left);
        console.error(
          `[artifacts] merged store ${from} into ${to}, but ${stray.length} folder(s) stayed in ${from}; nothing was deleted`,
        );
      } else {
        await rm(storeDir(from), { recursive: true, force: true });
        console.log(`[artifacts] project key changed, merged store ${from} into ${to}`);
      }
    }),
  );
  emitChange(to);
}

/** Old tickets for the project stop working from here on. */
function retire(projectId: string): void {
  generations.set(projectId, (generations.get(projectId) ?? 0) + 1);
}

/**
 * Moves a project's store from one slug to another, or only waits for the old store's running
 * calls when another project keeps using it. Either way, every write the project started
 * before this finished first. Call retire(projectId) first, so its old tickets fail from then on.
 */
async function relocate(projectId: string, from: string, to: string, others: Map<string, string>): Promise<void> {
  const shared = [...others].some(([id, other]) => id !== projectId && other === from);
  try {
    if (shared) {
      await withLock(from, async () => undefined);
      console.log(`[artifacts] store ${from} is shared with another project, not moving it`);
    } else {
      await moveStore(from, to);
    }
  } catch (error) {
    console.error(`[artifacts] could not move store ${from} to ${to}, will retry`, error);
    throw new StoreMoveFailedError(error instanceof Error ? error.message : String(error));
  }
}

async function persistProjectSlugs(map: Map<string, string>): Promise<void> {
  try {
    await saveProjectSlugs(map);
    unsaved = false;
  } catch (error) {
    unsaved = true;
    throw new StoreMoveFailedError(`projects.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Returns the store slug for a project and moves its store when the project's key changed.
 * A store another projectId still uses stays where it is. `keySeq` is the number of the
 * project-list answer the key came from: an answer older than the one that set the current
 * mapping is stale and never moves the store back.
 *
 * A failed move throws and keeps the old mapping; the next call tries again. When the move
 * worked but projects.json couldn't be written, the mapping in memory follows the store and
 * every later call first writes projects.json, refusing to go on until that works. So at most
 * one move is ever missing from projects.json, and a restart in that state is safe: the store
 * is gone from the old slug, so the next lookup only records where it is.
 */
export async function followProjectSlug(
  projectId: string,
  slug: string,
  options: { keySeq?: number } = {},
): Promise<StoreTicket> {
  const { keySeq } = options;
  assertProjectId(projectId);
  assertStoreKey(slug);
  const run = projectsLock.catch(() => undefined).then(async () => {
    const map = await loadProjectSlugs();
    if (unsaved) await persistProjectSlugs(map);
    const previous = map.get(projectId);
    const mappedBy = mappingSeqs.get(projectId);
    if (previous === slug) {
      if (keySeq !== undefined && (mappedBy === undefined || keySeq > mappedBy)) mappingSeqs.set(projectId, keySeq);
      return ticket(projectId, slug);
    }
    if (previous !== undefined && keySeq !== undefined && mappedBy !== undefined && keySeq < mappedBy) {
      return ticket(projectId, previous);
    }
    retire(projectId);
    if (previous) await relocate(projectId, previous, slug, map);
    const next = new Map(map);
    next.set(projectId, slug);
    projectSlugs = next;
    if (keySeq !== undefined) mappingSeqs.set(projectId, keySeq);
    else mappingSeqs.delete(projectId);
    await persistProjectSlugs(next);
    return ticket(projectId, slug);
  });
  projectsLock = run;
  return run;
}

/** The slug projects.json has for a project, without changing anything. */
export async function knownProjectSlug(projectId: string): Promise<string | undefined> {
  return (await loadProjectSlugs()).get(projectId);
}

/** projectId -> store slug for every project the plugin has seen. A copy, safe to keep. */
export async function knownProjectSlugs(): Promise<Map<string, string>> {
  return new Map(await loadProjectSlugs());
}

/** Store keys of every project that has a store folder under the store root. */
export async function listStoreKeys(): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(STORE_ROOT, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && STORE_KEY_PATTERN.test(entry.name))
    .filter((entry) => entry.name !== "." && entry.name !== ".." && !TEMP_DIR_PATTERN.test(entry.name))
    .map((entry) => entry.name);
}

/**
 * Reads a project's index without the lock and without any write: no sweep, no rebuild of a
 * damaged file. For search, which must not change anything on disk. Missing index: []. A damaged
 * or newer index throws, so the caller can skip that project.
 */
export async function peekArtifacts(storeKey: string): Promise<ArtifactRecord[]> {
  let raw: string;
  try {
    raw = await readFile(indexPath(storeKey), "utf8");
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const document = JSON.parse(raw) as { version?: unknown; artifacts?: unknown } | null;
  if (!document || typeof document !== "object" || !Array.isArray(document.artifacts)) {
    throw new Error("index.json has no artifacts list");
  }
  if (document.version !== 1) throw new Error(`index.json has version ${String(document.version)}`);
  const records: ArtifactRecord[] = [];
  for (const entry of document.artifacts) {
    const result = artifactRecord.safeParse(entry);
    if (result.success) records.push(result.data);
  }
  return records;
}

export async function listArtifacts(storeKey: string, owner?: StoreOwner): Promise<ArtifactRecord[]> {
  const { records } = await withLock(storeKey, () => loadIndex(storeKey), owner);
  return [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getArtifact(storeKey: string, id: string, owner?: StoreOwner): Promise<ArtifactRecord> {
  assertArtifactId(id);
  const { records, removed } = await withLock(storeKey, () => loadIndex(storeKey), owner);
  const record = records.find((artifact) => artifact.id === id);
  if (record) return record;
  if (removed.some((artifact) => artifact.id === id)) {
    throw new Error(`Artifact ${id} was removed. The user can restore it under Recently removed in the Artifacts tab.`);
  }
  throw new Error(`No artifact ${id} in this project`);
}

/** Reads at most maxBytes from the start of a file. Refuses symlinks and anything not a regular file. */
export async function readPrefix(
  file: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  // O_NOFOLLOW is missing on Windows; there the regular-file check below still applies.
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path.basename(file)} is not a regular file`);
    const { size } = info;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { buffer: buffer.subarray(0, offset), truncated: size > offset };
  } finally {
    await handle.close();
  }
}

export interface SaveArtifactInput {
  storeKey: string;
  title: string;
  description?: string;
  /** Text body to store. Exactly one of content or sourcePath. */
  content?: string;
  /** Absolute, already checked path to an existing file to copy in. */
  sourcePath?: string;
  filename?: string;
  /**
   * Replace the file of an existing artifact and keep its id. When another agent saved the
   * artifact, its old version is kept under Recently removed with a new id.
   */
  replaceId?: string;
  agent: { id: string | null; title: string | null; provider: string | null };
  workspace: { id: string | null; name: string | null };
  /**
   * With replaceId: replace only the version the caller saw. When someone saved another version
   * since, a new artifact is saved instead.
   */
  replaceIfUnchanged?: Pick<ArtifactRecord, "updatedAt" | "agentId" | "origin">;
  /** How the artifact got here. Defaults to "tool". */
  origin?: ArtifactRecord["origin"];
  signal?: AbortSignal;
  /** The project the write is for. Refused when the project's store moved since the lookup. */
  owner?: StoreOwner;
}

/** A second name for a file that is never written in place, or a copy where links don't work. */
async function linkOrCopy(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    if (isMissing(error)) throw error;
    await copyFile(from, to, fsConstants.COPYFILE_FICLONE);
  }
}

function checkSize(size: number): void {
  if (size > MAX_ARTIFACT_BYTES) {
    throw new Error(`Artifact is ${size} bytes; the limit is ${MAX_ARTIFACT_BYTES}`);
  }
}

/** Reason shown under Recently removed for the old version of a replaced artifact. */
export const REPLACED_REASON = "Replaced by a newer version";

export interface SaveResult {
  record: ArtifactRecord;
  /** The old version, kept under Recently removed, when the save replaced another agent's artifact. */
  kept: RemovedArtifactRecord | null;
}

export async function saveArtifact(input: SaveArtifactInput): Promise<ArtifactRecord> {
  return (await storeArtifact(input)).record;
}

/** Saves an artifact and reports the old version it kept, if any. */
export async function storeArtifact(input: SaveArtifactInput): Promise<SaveResult> {
  const { storeKey } = input;
  assertStoreKey(storeKey);
  if ((input.content === undefined) === (input.sourcePath === undefined)) {
    throw new Error("Pass exactly one of content or path");
  }
  if (input.sourcePath !== undefined) {
    if (!path.isAbsolute(input.sourcePath)) throw new Error("path must be absolute");
    const info = await stat(input.sourcePath);
    if (!info.isFile()) throw new Error(`${input.sourcePath} is not a regular file`);
    checkSize(info.size);
  } else {
    checkSize(Buffer.byteLength(input.content ?? "", "utf8"));
  }

  const title = input.title.trim().slice(0, 200) || "Untitled";

  return withOwnerLock(storeKey, input.owner, async () => {
    const index = await loadIndex(storeKey);
    let existingIndex =
      input.replaceId === undefined ? -1 : index.records.findIndex((a) => a.id === input.replaceId);
    if (input.replaceId !== undefined && existingIndex === -1) {
      if (index.removed.some((record) => record.id === input.replaceId)) {
        throw new Error(
          `Artifact ${input.replaceId} was removed, so it can't be replaced. Save the new version without replace_id.`,
        );
      }
      throw new Error(`No artifact ${input.replaceId} in this project to replace`);
    }
    const seen = input.replaceIfUnchanged;
    const current = existingIndex === -1 ? null : index.records[existingIndex];
    if (
      current &&
      seen &&
      (current.updatedAt !== seen.updatedAt || current.agentId !== seen.agentId || current.origin !== seen.origin)
    ) {
      existingIndex = -1;
    }
    const previous = existingIndex === -1 ? null : index.records[existingIndex];
    // An agent can rework its own artifact freely. Someone else's old version stays restorable.
    const keepPrevious = previous !== null && (previous.agentId === null || previous.agentId !== input.agent.id);
    const requestedName =
      input.filename ??
      (input.sourcePath !== undefined
        ? path.basename(input.sourcePath)
        : (previous?.filename ?? `${slugify(title)}.md`));
    const filename = safeFilename(requestedName, `${slugify(title)}.md`);
    const id = previous?.id ?? newArtifactId();
    const dir = path.join(filesDir(storeKey), id);
    const staging = `${dir}.staging-${randomBytes(4).toString("hex")}`;
    const backup = `${dir}.old-${randomBytes(4).toString("hex")}`;

    // 1. Write the new file next to the live folder.
    await mkdir(staging, { recursive: true });
    const stagedFile = path.join(staging, filename);
    let size: number;
    try {
      if (input.sourcePath !== undefined) await copyFile(input.sourcePath, stagedFile);
      else await writeFile(stagedFile, input.content ?? "", "utf8");
      await chmod(stagedFile, 0o644);
      size = (await stat(stagedFile)).size;
      checkSize(size);
      input.signal?.throwIfAborted();
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }

    const now = new Date(Date.now()).toISOString();
    const record: ArtifactRecord = {
      id,
      title,
      description: input.description?.trim() || previous?.description || null,
      filename,
      ...classifyFilename(filename),
      size,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      agentId: input.agent.id,
      agentTitle: input.agent.title,
      provider: input.agent.provider,
      workspaceId: input.workspace.id,
      workspaceName: input.workspace.name,
      sourcePath: input.sourcePath ?? null,
      origin: input.origin ?? "tool",
    };
    artifactFilePath(storeKey, record);

    // 2. Keep another agent's old version: link its file into a staging folder under a new id.
    // The live folder swap below works as without a kept version, so a crash at any point still
    // leaves the old version under its own id or in the .old backup that the sweep puts back.
    let kept: RemovedArtifactRecord | null = null;
    let keptStaging: string | null = null;
    if (previous && keepPrevious) {
      const keptId = newArtifactId();
      const keptStagingDir = `${path.join(filesDir(storeKey), keptId)}.staging-${randomBytes(4).toString("hex")}`;
      try {
        await mkdir(keptStagingDir, { recursive: true });
        await linkOrCopy(artifactFilePath(storeKey, previous), path.join(keptStagingDir, previous.filename));
        keptStaging = keptStagingDir;
        kept = {
          ...previous,
          id: keptId,
          removal: {
            agentId: input.agent.id,
            agentTitle: input.agent.title,
            provider: input.agent.provider,
            workspaceName: input.workspace.name,
            reason: REPLACED_REASON,
            at: now,
          },
        };
      } catch (error) {
        await rm(keptStagingDir, { recursive: true, force: true });
        // The old file is gone (moved or deleted by hand), so there's nothing to keep.
        if (!isMissing(error)) {
          await rm(staging, { recursive: true, force: true });
          throw error;
        }
      }
    }

    // Copying a large old version can take a while: a call canceled meanwhile changes nothing.
    if (input.signal?.aborted) {
      await rm(staging, { recursive: true, force: true });
      if (keptStaging) await rm(keptStaging, { recursive: true, force: true });
      input.signal.throwIfAborted();
    }

    // 3. Swap folders, keeping the old one until the index is written.
    let hadPrevious = false;
    try {
      await rename(dir, backup);
      hadPrevious = true;
    } catch (error) {
      if (!isMissing(error)) {
        await rm(staging, { recursive: true, force: true });
        if (keptStaging) await rm(keptStaging, { recursive: true, force: true });
        throw error;
      }
    }
    let keptDir: string | null = null;
    try {
      await rename(staging, dir);
      if (kept && keptStaging) {
        // Before the index write, so the index never lists a kept version without its folder.
        // A crash right after this leaves an unlisted folder, never a missing file.
        const target = path.join(filesDir(storeKey), kept.id);
        await rename(keptStaging, target);
        keptDir = target;
      }
      const records =
        existingIndex === -1
          ? [...index.records, record]
          : index.records.map((artifact, i) => (i === existingIndex ? record : artifact));
      await writeIndex(storeKey, kept ? { ...index, records, removed: [...index.removed, kept] } : { ...index, records });
    } catch (error) {
      // 4. Roll back so the index and the files still match. The live folder comes first.
      await rm(dir, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
      if (hadPrevious) await rename(backup, dir).catch(() => undefined);
      if (keptStaging) await rm(keptStaging, { recursive: true, force: true });
      if (keptDir) await rm(keptDir, { recursive: true, force: true });
      throw error;
    }
    if (hadPrevious) await rm(backup, { recursive: true, force: true });
    emitChange(storeKey);
    return { record, kept };
  });
}

export async function deleteArtifact(storeKey: string, id: string, owner?: StoreOwner): Promise<boolean> {
  assertArtifactId(id);
  return withOwnerLock(storeKey, owner, async () => {
    const index = await loadIndex(storeKey);
    const record = index.records.find((artifact) => artifact.id === id);
    if (!record) return false;
    await writeIndex(storeKey, { ...index, records: index.records.filter((artifact) => artifact.id !== id) });
    await rm(path.dirname(artifactFilePath(storeKey, record)), { recursive: true, force: true });
    emitChange(storeKey);
    return true;
  });
}

/** Who removed artifacts, and why. */
export interface Removal {
  agentId: string | null;
  agentTitle: string | null;
  provider: string | null;
  workspaceName: string | null;
  reason: string | null;
}

function isExpired(record: RemovedArtifactRecord, cutoff: number): boolean {
  return Date.parse(record.removal.at) < cutoff;
}

/**
 * Deletes removed artifacts older than the retention time. Folders first, then the index, so a
 * crash or a failed delete leaves the entry listed and the next call tries again. A folder that
 * a live or unreadable entry also points to is never deleted.
 */
async function purgeExpired(storeKey: string, index: LoadedIndex): Promise<LoadedIndex> {
  const cutoff = Date.now() - REMOVED_RETENTION_MS;
  const expired = index.removed.filter((record) => isExpired(record, cutoff));
  if (expired.length === 0) return index;
  const kept = keptIds(index);
  for (const record of index.removed) if (!isExpired(record, cutoff)) kept.add(record.id);
  const gone = new Set<RemovedArtifactRecord>();
  for (const record of expired) {
    try {
      if (!kept.has(record.id)) {
        await rm(path.dirname(artifactFilePath(storeKey, record)), { recursive: true, force: true });
      }
      gone.add(record);
    } catch (error) {
      console.error(`[artifacts] could not delete expired artifact ${record.id}, will retry`, error);
    }
  }
  if (gone.size === 0) return index;
  const next = { ...index, removed: index.removed.filter((record) => !gone.has(record)) };
  await writeIndex(storeKey, next);
  return next;
}

/**
 * Live artifacts, newest first, and the removed ones that haven't expired, newest removal first.
 * An expired entry whose folder couldn't be deleted yet stays in index.json for the next try,
 * but is never listed.
 */
export async function listWithRemoved(
  storeKey: string,
  owner?: StoreOwner,
): Promise<{ artifacts: ArtifactRecord[]; removed: RemovedArtifactRecord[] }> {
  const index = await withOwnerLock(storeKey, owner, async () => {
    return purgeExpired(storeKey, await loadIndex(storeKey));
  });
  const cutoff = Date.now() - REMOVED_RETENTION_MS;
  return {
    artifacts: [...index.records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    removed: index.removed
      .filter((record) => !isExpired(record, cutoff))
      .sort((a, b) => b.removal.at.localeCompare(a.removal.at)),
  };
}

/**
 * Moves artifacts to the project's removed list. Their files stay where they are until they
 * expire, so a restore is just an index change. Ids that aren't live artifacts are reported back.
 * A canceled call changes nothing.
 */
export async function removeArtifacts(
  storeKey: string,
  ids: readonly string[],
  removal: Removal,
  options: { signal?: AbortSignal; owner?: StoreOwner } = {},
): Promise<{ removed: ArtifactRecord[]; missing: string[] }> {
  const { signal, owner } = options;
  for (const id of ids) assertArtifactId(id);
  signal?.throwIfAborted();
  return withOwnerLock(storeKey, owner, async () => {
    signal?.throwIfAborted();
    const index = await purgeExpired(storeKey, await loadIndex(storeKey));
    const wanted = new Set(ids);
    const removed = index.records.filter((record) => wanted.has(record.id));
    const found = new Set(removed.map((record) => record.id));
    const missing = [...wanted].filter((id) => !found.has(id));
    if (removed.length === 0) return { removed, missing };
    const at = new Date(Date.now()).toISOString();
    const reason = removal.reason?.trim().slice(0, 500) || null;
    signal?.throwIfAborted();
    await writeIndex(storeKey, {
      ...index,
      records: index.records.filter((record) => !found.has(record.id)),
      // A restore that found a live copy may have left an older entry with the same id behind.
      removed: [
        ...index.removed.filter((record) => !found.has(record.id)),
        ...removed.map((record) => ({ ...record, removal: { ...removal, at, reason } })),
      ],
    });
    emitChange(storeKey);
    return { removed, missing };
  });
}

/**
 * What a restore did: "restored", "gone" when the entry isn't there (already restored, or
 * expired), "file-missing" when its file is gone, "already-live" when an artifact with that id
 * is in the list again.
 */
export type RestoreStatus = "restored" | "gone" | "file-missing" | "already-live";

/** Puts a removed artifact back in the list, unless it expired. */
export async function restoreArtifact(storeKey: string, id: string, owner?: StoreOwner): Promise<RestoreStatus> {
  assertArtifactId(id);
  return withOwnerLock(storeKey, owner, async () => {
    const index = await purgeExpired(storeKey, await loadIndex(storeKey));
    const cutoff = Date.now() - REMOVED_RETENTION_MS;
    // An expired entry can still be here when deleting its folder failed. It stays expired.
    const entry = index.removed.find((record) => record.id === id && !isExpired(record, cutoff));
    if (!entry) return "gone";
    const { removal: _removal, ...record } = entry;
    const live = index.records.some((item) => item.id === id);
    const fileThere = await exists(artifactFilePath(storeKey, record));
    const status: RestoreStatus = live ? "already-live" : fileThere ? "restored" : "file-missing";
    await writeIndex(storeKey, {
      ...index,
      records: status === "restored" ? [...index.records, record] : index.records,
      removed: index.removed.filter((item) => item.id !== id),
    });
    emitChange(storeKey);
    return status;
  });
}
