import { readFileSync } from "node:fs";
import path from "node:path";
import { STORE_ROOT } from "./store";

/**
 * Optional staged rollout of the session behavior, read once when the plugin starts:
 * `<store root>/rollout.json` with `workspaceIds` and `cwdPrefixes` (each a list of strings).
 * Without the file every workspace gets the current behavior. With it, only matching workspaces
 * do (project check before the tools are added, artifacts_remove, the longer instruction); the
 * others keep the earlier behavior (save, list and read, no check). After editing the file, run
 * `paseo plugin reload project-artifacts`.
 */
export interface Rollout {
  workspaceIds: readonly string[] | null;
  cwdPrefixes: readonly string[] | null;
}

export const ROLLOUT_FILE = path.join(STORE_ROOT, "rollout.json");

const EVERYWHERE: Rollout = { workspaceIds: null, cwdPrefixes: null };
const NOWHERE: Rollout = { workspaceIds: [], cwdPrefixes: [] };

function stringList(value: unknown, field: string): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${field} must be a list of non-empty strings`);
  }
  return value;
}

/** Parses the file's text. A broken file stages nothing, so it can't turn a change on everywhere. */
export function parseRollout(source: string | null): Rollout {
  if (source === null) return EVERYWHERE;
  try {
    const parsed = JSON.parse(source) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object");
    const record = parsed as Record<string, unknown>;
    return {
      workspaceIds: stringList(record.workspaceIds, "workspaceIds"),
      cwdPrefixes: stringList(record.cwdPrefixes, "cwdPrefixes"),
    };
  } catch (error) {
    console.error(`[artifacts] ${ROLLOUT_FILE} is invalid, so no workspace gets the staged behavior`, error);
    return NOWHERE;
  }
}

function readRollout(): Rollout {
  try {
    return parseRollout(readFileSync(ROLLOUT_FILE, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseRollout(null);
    console.error(`[artifacts] could not read ${ROLLOUT_FILE}, so no workspace gets the staged behavior`, error);
    return NOWHERE;
  }
}

let rollout: Rollout = readRollout();

/** For tests. */
export function setRollout(next: Rollout): void {
  rollout = next;
}

function underPrefix(cwd: string, prefix: string): boolean {
  const base = prefix.endsWith(path.sep) ? prefix.slice(0, -1) : prefix;
  return cwd === base || cwd.startsWith(`${base}${path.sep}`);
}

/** True when this session gets the current behavior. */
export function isStaged(workspaceId: string, cwd: string, current: Rollout = rollout): boolean {
  if (current.workspaceIds === null && current.cwdPrefixes === null) return true;
  if (current.workspaceIds?.includes(workspaceId)) return true;
  return (current.cwdPrefixes ?? []).some((prefix) => underPrefix(cwd, prefix));
}
