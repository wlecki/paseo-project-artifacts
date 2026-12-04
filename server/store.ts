import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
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
  artifactRecord,
  classifyFilename,
  type ArtifactRecord,
} from "../shared/artifacts";

const PASEO_HOME = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
export const STORE_ROOT = path.join(PASEO_HOME, "plugin-data", "project-artifacts");
/** A project slug from slugFor (server/project.ts). */
const STORE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
const MAX_FILENAME_BYTES = 200;
const TEMP_DIR_PATTERN = /\.(staging|old)-[0-9a-f]+$/;

const changes = new EventEmitter();
changes.setMaxListeners(0);
const locks = new Map<string, Promise<unknown>>();
const swept = new Set<string>();

interface LoadedIndex {
  records: ArtifactRecord[];
  /** Entries this version can't parse. Written back as is, so a newer field doesn't get dropped. */
  unknown: unknown[];
}

function assertStoreKey(storeKey: string): void {
  if (!STORE_KEY_PATTERN.test(storeKey) || storeKey === "." || storeKey === "..") {
    throw new Error(`Invalid artifact store key: ${storeKey}`);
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

/** Runs index reads and writes one at a time per project inside this process. */
function withLock<T>(storeKey: string, task: () => Promise<T>): Promise<T> {
  assertStoreKey(storeKey);
  const previous = locks.get(storeKey) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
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

async function loadIndex(storeKey: string): Promise<LoadedIndex> {
  let raw: string;
  try {
    raw = await readFile(indexPath(storeKey), "utf8");
  } catch (error) {
    if (isMissing(error)) return { records: [], unknown: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const document = parsed as { version?: unknown; artifacts?: unknown } | undefined;
  if (!document || typeof document !== "object" || !Array.isArray(document.artifacts)) {
    // Keep the damaged file for inspection and rebuild what we can from files/.
    const backup = `${indexPath(storeKey)}.corrupt-${Date.now()}`;
    await rename(indexPath(storeKey), backup);
    console.error(`[artifacts] index.json for ${storeKey} was unreadable, moved to ${backup}`);
    const records = await rebuildFromFiles(storeKey);
    await writeIndex(storeKey, { records, unknown: [] });
    return { records, unknown: [] };
  }
  if (document.version !== 1) {
    throw new Error(
      `index.json for this project has version ${String(document.version)}. Update the artifacts plugin.`,
    );
  }
  const records: ArtifactRecord[] = [];
  const unknown: unknown[] = [];
  for (const entry of document.artifacts) {
    const result = artifactRecord.safeParse(entry);
    if (result.success) records.push(result.data);
    else unknown.push(entry);
  }
  return { records, unknown };
}

async function writeIndex(storeKey: string, index: LoadedIndex): Promise<void> {
  const target = indexPath(storeKey);
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const body = `${JSON.stringify({ version: 1, artifacts: [...index.records, ...index.unknown] }, null, 2)}\n`;
  const handle = await open(temp, "w", 0o644);
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, target);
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
let projectSlugs: Map<string, string> | null = null;
let projectsLock: Promise<unknown> = Promise.resolve();

async function loadProjectSlugs(): Promise<Map<string, string>> {
  if (projectSlugs) return projectSlugs;
  const map = new Map<string, string>();
  try {
    const doc = JSON.parse(await readFile(PROJECTS_FILE, "utf8")) as { projects?: Record<string, unknown> };
    for (const [projectId, slug] of Object.entries(doc.projects ?? {})) {
      if (typeof slug === "string" && STORE_KEY_PATTERN.test(slug)) map.set(projectId, slug);
    }
  } catch (error) {
    if (!isMissing(error)) console.error("[artifacts] projects.json unreadable, starting a new one", error);
  }
  projectSlugs = map;
  return map;
}

async function saveProjectSlugs(map: Map<string, string>): Promise<void> {
  await mkdir(STORE_ROOT, { recursive: true });
  const temp = `${PROJECTS_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const body = `${JSON.stringify({ version: 1, projects: Object.fromEntries(map) }, null, 2)}\n`;
  const handle = await open(temp, "w", 0o644);
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, PROJECTS_FILE);
}

/** Moves one project's store to a new slug, merging when the target already exists. */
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
      const taken = new Set(target.records.map((record) => record.id));
      await mkdir(filesDir(to), { recursive: true });
      for (const record of source.records) {
        if (taken.has(record.id)) continue;
        const fromDir = path.join(filesDir(from), record.id);
        if (await exists(fromDir)) await rename(fromDir, path.join(filesDir(to), record.id));
        target.records.push(record);
        taken.add(record.id);
        // Write after every move, so a failure halfway leaves no file outside an index.
        await writeIndex(to, target);
      }
      if (source.unknown.length > 0) {
        target.unknown.push(...source.unknown);
        await writeIndex(to, target);
      }
      await rm(storeDir(from), { recursive: true, force: true });
      console.log(`[artifacts] project key changed, merged store ${from} into ${to}`);
    }),
  );
  emitChange(to);
}

/**
 * Returns the store slug for a project and moves its store when the project's key changed.
 * A store another projectId still uses stays where it is.
 */
export async function followProjectSlug(projectId: string, slug: string): Promise<string> {
  assertStoreKey(slug);
  if (projectSlugs?.get(projectId) === slug) return slug;
  const run = projectsLock.catch(() => undefined).then(async () => {
    const map = await loadProjectSlugs();
    const previous = map.get(projectId);
    if (previous === slug) return slug;
    if (previous) {
      const shared = [...map].some(([id, other]) => id !== projectId && other === previous);
      if (shared) {
        console.log(`[artifacts] store ${previous} is shared with another project, not moving it`);
      } else {
        try {
          await moveStore(previous, slug);
        } catch (error) {
          // Keep the old mapping so the next call tries again.
          console.error(`[artifacts] could not move store ${previous} to ${slug}, will retry`, error);
          return slug;
        }
      }
    }
    map.set(projectId, slug);
    await saveProjectSlugs(map);
    return slug;
  });
  projectsLock = run;
  return run;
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

export async function listArtifacts(storeKey: string): Promise<ArtifactRecord[]> {
  const { records } = await withLock(storeKey, () => loadIndex(storeKey));
  return [...records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getArtifact(storeKey: string, id: string): Promise<ArtifactRecord> {
  assertArtifactId(id);
  const { records } = await withLock(storeKey, () => loadIndex(storeKey));
  const record = records.find((artifact) => artifact.id === id);
  if (!record) throw new Error(`No artifact ${id} in this project`);
  return record;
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
  /** Replace the file of an existing artifact and keep its id. */
  replaceId?: string;
  agent: { id: string | null; title: string | null; provider: string | null };
  workspace: { id: string | null; name: string | null };
  /** How the artifact got here. Defaults to "tool". */
  origin?: ArtifactRecord["origin"];
  signal?: AbortSignal;
}

function checkSize(size: number): void {
  if (size > MAX_ARTIFACT_BYTES) {
    throw new Error(`Artifact is ${size} bytes; the limit is ${MAX_ARTIFACT_BYTES}`);
  }
}

export async function saveArtifact(input: SaveArtifactInput): Promise<ArtifactRecord> {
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

  return withLock(storeKey, async () => {
    const index = await loadIndex(storeKey);
    const existingIndex =
      input.replaceId === undefined ? -1 : index.records.findIndex((a) => a.id === input.replaceId);
    if (input.replaceId !== undefined && existingIndex === -1) {
      throw new Error(`No artifact ${input.replaceId} in this project to replace`);
    }
    const previous = existingIndex === -1 ? null : index.records[existingIndex];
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

    const now = new Date().toISOString();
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

    // 2. Swap folders, keeping the old one until the index is written.
    let hadPrevious = false;
    try {
      await rename(dir, backup);
      hadPrevious = true;
    } catch (error) {
      if (!isMissing(error)) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
    }
    try {
      await rename(staging, dir);
      const records =
        existingIndex === -1
          ? [...index.records, record]
          : index.records.map((artifact, i) => (i === existingIndex ? record : artifact));
      await writeIndex(storeKey, { records, unknown: index.unknown });
    } catch (error) {
      // 3. Roll back so the index and the files still match.
      await rm(dir, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
      if (hadPrevious) await rename(backup, dir).catch(() => undefined);
      throw error;
    }
    if (hadPrevious) await rm(backup, { recursive: true, force: true });
    emitChange(storeKey);
    return record;
  });
}

export async function deleteArtifact(storeKey: string, id: string): Promise<boolean> {
  assertArtifactId(id);
  return withLock(storeKey, async () => {
    const index = await loadIndex(storeKey);
    const record = index.records.find((artifact) => artifact.id === id);
    if (!record) return false;
    await writeIndex(storeKey, {
      records: index.records.filter((artifact) => artifact.id !== id),
      unknown: index.unknown,
    });
    await rm(path.dirname(artifactFilePath(storeKey, record)), { recursive: true, force: true });
    emitChange(storeKey);
    return true;
  });
}
