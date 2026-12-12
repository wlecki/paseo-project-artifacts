import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { followProjectSlug } from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

const PROJECT_LIST_TTL_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;

interface WorkspaceInfo {
  projectId: string;
  projectName: string;
  rootPath: string;
  workspaceName: string;
}

export interface ProjectRef {
  /** Paseo projectKey, or `path:<root>` on hosts that don't report one. */
  key: string;
  /** Folder name under the store root: a readable part of the key plus a short hash. */
  slug: string;
  name: string;
  workspaceName: string;
}

/** Names can change (auto-title after the first prompt, renames), so they are re-read after this. */
const NAME_TTL_MS = 30_000;

/** A workspace never moves to another project, but its names change, so entries carry a time. */
const workspaceCache = new Map<string, { at: number; info: WorkspaceInfo }>();
let projectKeys: { at: number; keys: Map<string, string>; anyKey: boolean } | null = null;

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Turns a project key into a folder name: a readable part plus a short hash of the full key.
 * Only [A-Za-z0-9._-], and the hash suffix means it can never be "." or "..".
 */
export function slugFor(key: string): string {
  const readable = key
    .replace(/^[a-z]+:/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+|_+$/g, "")
    .slice(0, 80);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `${readable || "project"}-${hash}`;
}

async function workspaceInfo(paseo: PaseoApi, workspaceId: string, timeoutMs: number): Promise<WorkspaceInfo> {
  const cached = workspaceCache.get(workspaceId);
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.info;
  try {
    const workspace = await withTimeout(paseo.workspaces.ref(workspaceId).refresh(), timeoutMs, "workspace lookup");
    if (!workspace) throw new Error(`Workspace ${workspaceId} not found`);
    const info = {
      // projectId never changes for a workspace, so keep the first one we saw.
      projectId: cached?.info.projectId ?? workspace.projectId,
      projectName: workspace.projectCustomName || workspace.projectDisplayName,
      rootPath: workspace.projectRootPath,
      workspaceName: workspace.title || workspace.name,
    };
    workspaceCache.set(workspaceId, { at: Date.now(), info });
    return info;
  } catch (error) {
    // A slow or busy daemon shouldn't break artifacts we could already resolve. Names may be stale.
    if (cached) return cached.info;
    throw error;
  }
}

/**
 * Returns the project's key. Falls back to null only on hosts that report no keys at all;
 * a host that has keys but not for this project throws, so artifacts never fork silently.
 */
async function projectKey(paseo: PaseoApi, projectId: string, timeoutMs: number): Promise<string | null> {
  const fresh = projectKeys && Date.now() - projectKeys.at < PROJECT_LIST_TTL_MS;
  if (!fresh || !projectKeys!.keys.has(projectId)) {
    const { projects } = await withTimeout(paseo.projects.list(), timeoutMs, "project list");
    const keys = new Map<string, string>();
    for (const project of projects) {
      if (project.projectKey) keys.set(project.projectId, project.projectKey);
    }
    projectKeys = { at: Date.now(), keys, anyKey: keys.size > 0 };
  }
  const key = projectKeys!.keys.get(projectId);
  if (key) return key;
  if (projectKeys!.anyKey) throw new Error(`Project ${projectId} has no projectKey in the project list`);
  return null;
}

/** Maps a workspace to its project's artifact store. */
export async function resolveProject(
  paseo: PaseoApi,
  workspaceId: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<ProjectRef> {
  const info = await workspaceInfo(paseo, workspaceId, timeoutMs);
  const key = (await projectKey(paseo, info.projectId, timeoutMs)) ?? `path:${info.rootPath}`;
  const slug = await followProjectSlug(info.projectId, slugFor(key));
  return { key, slug, name: info.projectName, workspaceName: info.workspaceName };
}
