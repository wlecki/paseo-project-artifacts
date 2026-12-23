import { createHash } from "node:crypto";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { unavailableMessage, type UnavailableReason } from "../shared/artifacts";
import {
  StoreMovedError,
  StoreMoveFailedError,
  followProjectSlug,
  knownProjectSlug,
  type StoreOwner,
} from "./store";

const PROJECT_LIST_TTL_MS = 30_000;
export const LOOKUP_TIMEOUT_MS = 5_000;
/** Names can change (auto-title after the first prompt, renames), so they are re-read after this. */
const NAME_TTL_MS = 30_000;
/** Longer than any id or key Paseo makes. A longer value is treated as invalid. */
const MAX_IDENTITY_LENGTH = 4096;

/**
 * Paseo answered, and this workspace has no artifact store: it has no project, or its project
 * is gone or unusable. Not a lookup failure, so callers never fall back to an older answer.
 */
export class ProjectUnavailableError extends Error {
  readonly reason: UnavailableReason;
  constructor(reason: UnavailableReason, message = unavailableMessage(reason)) {
    super(message);
    this.name = "ProjectUnavailableError";
    this.reason = reason;
  }
}

export interface ProjectIdentity {
  projectId: string;
  /** Paseo projectKey, or `path:<root>` on hosts that report no keys at all. */
  key: string;
  /** Which project-list answer the key came from. Higher is newer. */
  keySeq: number;
  name: string;
  workspaceName: string | null;
}

export interface ProjectRef {
  /** Paseo projectKey, or `path:<root>` on hosts that don't report one. */
  key: string;
  /** Folder name under the store root: a readable part of the key plus a short hash. */
  slug: string;
  /** Pass to store writes, so a write never lands in a store the project moved away from. */
  owner: StoreOwner;
  name: string;
  workspaceName: string | null;
}

type WorkspaceLookup =
  | {
      kind: "project";
      projectId: string;
      projectName: string | null;
      rootPath: string | null;
      workspaceName: string | null;
    }
  | { kind: "unavailable"; reason: UnavailableReason };

interface ListedProject {
  key: string | null;
  name: string | null;
  rootPath: string | null;
}

interface ProjectList {
  projects: Map<string, ListedProject>;
  /** The host reports project keys at all (even one unusable key counts). */
  reportsKeys: boolean;
}

/** An answer from Paseo and the number of the request that got it. Higher is newer. */
interface Answer<T> {
  seq: number;
  value: T;
}

/** Each entry is Paseo's latest answer: a project, or no project. */
const workspaceCache = new Map<string, Answer<WorkspaceLookup> & { at: number }>();
const workspaceRequests = new Map<string, Promise<Answer<WorkspaceLookup>>>();
let workspaceSeq = 0;
let projectList: (Answer<ProjectList> & { at: number }) | null = null;
let listRequest: Promise<Answer<ProjectList>> | null = null;
let listSeq = 0;

/** Clears every cache and running request. For tests. */
export function resetProjectCaches(): void {
  workspaceCache.clear();
  workspaceRequests.clear();
  projectList = null;
  listRequest = null;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A non-empty string without control characters, as Paseo makes ids and keys. */
export function isIdentityText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_IDENTITY_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function usableRoot(value: unknown): string | null {
  return isIdentityText(value) && path.isAbsolute(value) ? value : null;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** A key the store accepts: Paseo's projectKey, or `path:` plus an absolute root folder. */
export function isStorageKey(key: unknown): key is string {
  if (!isIdentityText(key)) return false;
  if (key.startsWith("path:")) return usableRoot(key.slice("path:".length)) !== null;
  return true;
}

/**
 * Turns a project key into a folder name: a readable part plus a short hash of the full key.
 * Only [A-Za-z0-9._-], and the hash suffix means it can never be "." or "..".
 * Throws for anything that isn't a real key, so `path:null` and friends never get a folder.
 */
export function slugFor(key: string): string {
  if (!isStorageKey(key)) throw new Error(`Invalid project key: ${JSON.stringify(key)}`);
  const readable = key
    .replace(/^[a-z]+:/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+|_+$/g, "")
    .slice(0, 80);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `${readable || "project"}-${hash}`;
}

/** True when Paseo reports a projectKey for any project. Then no project falls back to its root. */
export function hostReportsKeys(projects: readonly unknown[]): boolean {
  return projects.some((project) => {
    const key = project && typeof project === "object" ? (project as Record<string, unknown>).projectKey : undefined;
    return typeof key === "string" && key.trim() !== "";
  });
}

/**
 * The store key for a project in Paseo's project list, by the same rule resolveProject uses:
 * its projectKey, or its root folder only when the host reports no keys at all. Null when
 * neither is usable.
 */
export function storageKeyFor(
  project: { projectKey?: unknown; projectRootPath?: unknown },
  hostHasKeys: boolean,
): string | null {
  if (isStorageKey(project.projectKey)) return project.projectKey;
  if (hostHasKeys) return null;
  const root = usableRoot(project.projectRootPath);
  return root ? `path:${root}` : null;
}

/** Reads what Paseo returned for a workspace, checking each field at run time. */
export function describeWorkspace(workspace: unknown): WorkspaceLookup {
  if (workspace === null || workspace === undefined) return { kind: "unavailable", reason: "no-workspace" };
  if (typeof workspace !== "object") return { kind: "unavailable", reason: "invalid-project" };
  const record = workspace as Record<string, unknown>;
  if (record.projectId === null) return { kind: "unavailable", reason: "no-project" };
  if (!isIdentityText(record.projectId)) return { kind: "unavailable", reason: "invalid-project" };
  return {
    kind: "project",
    projectId: record.projectId,
    projectName: optionalText(record.projectCustomName) ?? optionalText(record.projectDisplayName),
    rootPath: usableRoot(record.projectRootPath),
    workspaceName: optionalText(record.title) ?? optionalText(record.name),
  };
}

function describeProjects(projects: unknown): ProjectList {
  const list = Array.isArray(projects) ? projects : [];
  const map = new Map<string, ListedProject>();
  for (const project of list) {
    if (!project || typeof project !== "object") continue;
    const record = project as Record<string, unknown>;
    if (!isIdentityText(record.projectId)) continue;
    map.set(record.projectId, {
      key: isStorageKey(record.projectKey) ? record.projectKey : null,
      name: optionalText(record.projectCustomName) ?? optionalText(record.projectDisplayName),
      rootPath: usableRoot(record.projectRootPath),
    });
  }
  return { projects: map, reportsKeys: hostReportsKeys(list) };
}

/** Milliseconds left until the deadline, at least 1 so a spent budget still times out cleanly. */
function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

/**
 * One request per workspace at a time; callers that come while it runs share it. The answer is
 * cached when it arrives, even after the caller that started it gave up, unless a newer one is
 * already there.
 */
function fetchWorkspace(paseo: PaseoApi, workspaceId: string): Promise<Answer<WorkspaceLookup>> {
  const running = workspaceRequests.get(workspaceId);
  if (running) return running;
  const seq = ++workspaceSeq;
  const request = paseo.workspaces
    .ref(workspaceId)
    .refresh()
    .then((workspace: unknown) => {
      const value = describeWorkspace(workspace);
      const cached = workspaceCache.get(workspaceId);
      if (!cached || cached.seq < seq) {
        const before = cached?.value;
        if (before?.kind === "project" && (value.kind !== "project" || value.projectId !== before.projectId)) {
          const now = value.kind === "project" ? `project ${value.projectId}` : value.reason;
          console.log(`[artifacts] workspace ${workspaceId} moved from project ${before.projectId} to ${now}`);
        }
        workspaceCache.set(workspaceId, { at: Date.now(), seq, value });
      }
      return { seq, value };
    })
    .finally(() => {
      if (workspaceRequests.get(workspaceId) === request) workspaceRequests.delete(workspaceId);
    });
  workspaceRequests.set(workspaceId, request);
  return request;
}

/** This answer, unless a later request already got a newer one. A slow old answer never wins. */
function newestWorkspace(workspaceId: string, answer: Answer<WorkspaceLookup>): WorkspaceLookup {
  const cached = workspaceCache.get(workspaceId);
  return cached && cached.seq > answer.seq ? cached.value : answer.value;
}

async function lookupWorkspace(paseo: PaseoApi, workspaceId: string, deadline: number): Promise<WorkspaceLookup> {
  const cached = workspaceCache.get(workspaceId);
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.value;
  const request = fetchWorkspace(paseo, workspaceId);
  try {
    return newestWorkspace(workspaceId, await withTimeout(request, remaining(deadline), "workspace lookup"));
  } catch (error) {
    // A request that hangs must not hold up every later lookup, so the next one asks again.
    if (workspaceRequests.get(workspaceId) === request) workspaceRequests.delete(workspaceId);
    // Paseo didn't answer. Its last answer (a project, or no project) still holds; names may be old.
    const latest = workspaceCache.get(workspaceId);
    if (latest) return latest.value;
    throw error;
  }
}

function fetchProjectList(paseo: PaseoApi): Promise<Answer<ProjectList>> {
  if (listRequest) return listRequest;
  const seq = ++listSeq;
  const request = paseo.projects
    .list()
    .then(({ projects }: { projects: unknown }) => {
      const value = describeProjects(projects);
      if (!projectList || projectList.seq < seq) projectList = { at: Date.now(), seq, value };
      return { seq, value };
    })
    .finally(() => {
      if (listRequest === request) listRequest = null;
    });
  listRequest = request;
  return request;
}

type ProjectWorkspace = Extract<WorkspaceLookup, { kind: "project" }>;

/**
 * The project's store key from a project list. A project missing from the list is gone, and a
 * host that reports keys but no usable one for this project gets no store, so artifacts never
 * fork silently. Only hosts that report no keys at all fall back to the root folder, and only
 * when the workspace and the project agree on it.
 */
function keyFromList(list: ProjectList, workspace: ProjectWorkspace): { key: string; name: string | null } {
  const project = list.projects.get(workspace.projectId);
  if (!project) throw new ProjectUnavailableError("project-gone");
  if (project.key) return { key: project.key, name: project.name };
  if (list.reportsKeys) throw new ProjectUnavailableError("invalid-project");
  if (project.rootPath && workspace.rootPath && project.rootPath !== workspace.rootPath) {
    throw new ProjectUnavailableError("invalid-project");
  }
  const root = project.rootPath ?? workspace.rootPath;
  if (!root) throw new ProjectUnavailableError("invalid-project");
  return { key: `path:${root}`, name: project.name };
}

function keyFromAnswer(answer: Answer<ProjectList>, workspace: ProjectWorkspace) {
  return { ...keyFromList(answer.value, workspace), seq: answer.seq };
}

async function projectKey(
  paseo: PaseoApi,
  workspace: ProjectWorkspace,
  deadline: number,
): Promise<{ key: string; name: string | null; seq: number }> {
  const cached = projectList;
  const fresh = cached !== null && Date.now() - cached.at < PROJECT_LIST_TTL_MS;
  if (fresh && cached.value.projects.has(workspace.projectId)) return keyFromAnswer(cached, workspace);
  const request = fetchProjectList(paseo);
  let answer: Answer<ProjectList>;
  try {
    answer = await withTimeout(request, remaining(deadline), "project list");
  } catch (error) {
    if (listRequest === request) listRequest = null;
    // No fallback to an older list: the project's key may have changed since, and a write with
    // an old key would land in a store another project may now use. The caller can try again.
    throw error;
  }
  return keyFromAnswer(projectList && projectList.seq > answer.seq ? projectList : answer, workspace);
}

function sameAnswer(a: WorkspaceLookup, b: WorkspaceLookup): boolean {
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  return a.kind === b.kind;
}

/**
 * Finds the workspace's project without touching the disk. Throws ProjectUnavailableError when
 * Paseo says there is no usable project, and any other error when it couldn't be asked.
 */
export async function resolveIdentity(
  paseo: PaseoApi,
  workspaceId: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<ProjectIdentity> {
  if (!isIdentityText(workspaceId)) throw new ProjectUnavailableError("no-workspace");
  // One budget for the whole lookup, not one per request.
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const workspace = await lookupWorkspace(paseo, workspaceId, deadline);
    if (workspace.kind === "unavailable") throw new ProjectUnavailableError(workspace.reason);
    // A newer answer about the workspace may come in while the list loads. Then the list
    // result, a key or an error, is about the wrong project, so look again once.
    const changed = () => {
      const latest = workspaceCache.get(workspaceId)?.value;
      return latest !== undefined && !sameAnswer(latest, workspace);
    };
    let found;
    try {
      found = await projectKey(paseo, workspace, deadline);
    } catch (error) {
      if (attempt === 0 && changed()) continue;
      throw error;
    }
    if (changed()) {
      if (attempt === 0) continue;
      throw new Error("the workspace changed project during the lookup");
    }
    return {
      projectId: workspace.projectId,
      key: found.key,
      keySeq: found.seq,
      name: workspace.projectName || found.name || path.basename(workspace.rootPath ?? "") || found.key,
      workspaceName: workspace.workspaceName,
    };
  }
}

/** Maps a workspace to its project's artifact store, moving the store when the project key changed. */
export async function resolveProject(
  paseo: PaseoApi,
  workspaceId: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<ProjectRef> {
  const identity = await resolveIdentity(paseo, workspaceId, timeoutMs);
  const { slug, owner } = await followProjectSlug(identity.projectId, slugFor(identity.key), { keySeq: identity.keySeq });
  return { key: identity.key, slug, owner, name: identity.name, workspaceName: identity.workspaceName };
}

/**
 * The store slugs that belong to the workspace's project, read only: the slug of its current
 * key, and the one its store still sits under while a move is pending. Null when Paseo says
 * there is no project.
 */
export async function projectSlugs(
  paseo: PaseoApi,
  workspaceId: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<Set<string> | null> {
  try {
    const identity = await resolveIdentity(paseo, workspaceId, timeoutMs);
    const slugs = new Set([slugFor(identity.key)]);
    const known = await knownProjectSlug(identity.projectId);
    if (known) slugs.add(known);
    return slugs;
  } catch (error) {
    if (error instanceof ProjectUnavailableError) return null;
    throw error;
  }
}

/** A message for agents and the panel: what went wrong and what to do. */
export function lookupFailureMessage(error: unknown): string {
  if (error instanceof ProjectUnavailableError) return error.message;
  // Store errors already say what happened and what to do.
  if (error instanceof StoreMovedError || error instanceof StoreMoveFailedError) return error.message;
  const detail = error instanceof Error ? error.message : String(error);
  return `Couldn't look up this workspace's project in Paseo (${detail}). Try again in a moment.`;
}
