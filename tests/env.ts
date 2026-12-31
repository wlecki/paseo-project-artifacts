// Import this before any plugin module. The store reads PASEO_HOME when it loads, so each
// suite imports plugin modules dynamically, after this file has set it.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The plugin folder (the parent of tests/). */
export const root = path.resolve(import.meta.dir, "..");

/** A fresh Paseo home for this run, removed when the process exits. */
export const home = mkdtempSync(path.join(tmpdir(), "project-artifacts-test-"));
process.env.PASEO_HOME = home;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

/** Stops a suite that would write outside its temp home. */
export function checkStoreRoot(storeRoot: string): void {
  if (!storeRoot.startsWith(home + path.sep)) throw new Error(`wrong STORE_ROOT ${storeRoot}`);
}

let pass = 0;
let fail = 0;

export function ok(condition: unknown, message: string): void {
  if (condition) pass++;
  else {
    fail++;
    console.log("FAIL", message);
  }
}

export function eq(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, `${message}\n  expected ${e}\n  actual   ${a}`);
}

/** Resolves to the error a promise rejects with, or null when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as Error;
  }
}

/** Prints the result and sets the exit code. Call once at the end of a suite. */
export function done(name: string): void {
  console.log(`${name}: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
}

/** Folder names directly under the store root, sorted. */
export function storeFolders(storeRoot: string): string[] {
  if (!existsSync(storeRoot)) return [];
  return readdirSync(storeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function projectsJson(storeRoot: string): Record<string, string> {
  const file = path.join(storeRoot, "projects.json");
  if (!existsSync(file)) return {};
  return (JSON.parse(readFileSync(file, "utf8")) as { projects: Record<string, string> }).projects;
}

// --- Controlled clock. Code reads Date.now(); setTimeout still uses real time.
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
export function advance(ms: number): void {
  offset += ms;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- A fake Paseo SDK with just what the plugin calls.
type Answer<T> = T | Error | "hang" | Deferred<T>;

export interface FakeWorkspace {
  id?: string;
  projectId: string | null;
  projectDisplayName: string | null;
  projectCustomName?: string | null;
  projectRootPath: string | null;
  title?: string | null;
  name?: string | null;
}

export interface FakeProject {
  projectId: string;
  projectKey?: string;
  projectDisplayName: string;
  projectCustomName?: string | null;
  projectRootPath: string;
}

function answer<T>(value: Answer<T>): Promise<T> {
  if (value === "hang") return new Promise<T>(() => {});
  if (value instanceof Error) return Promise.reject(value);
  if (value && typeof value === "object" && "promise" in value && "resolve" in value) {
    return (value as Deferred<T>).promise;
  }
  return Promise.resolve(value as T);
}

export function fakePaseo() {
  const state = {
    workspaces: new Map<string, Answer<FakeWorkspace | null>>(),
    projects: [] as FakeProject[] | Error | "hang" | Deferred<FakeProject[]>,
    calls: { refresh: 0, list: 0, timeline: 0, permission: 0 },
    timeline: async (_agentId: string, _options: unknown): Promise<unknown> => ({ entries: [], hasOlder: false }),
    permissionResponses: [] as unknown[],
  };
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: () => {
          state.calls.refresh++;
          return answer(state.workspaces.has(id) ? state.workspaces.get(id)! : null);
        },
      }),
    },
    projects: {
      list: () => {
        state.calls.list++;
        const value = state.projects;
        if (Array.isArray(value)) return Promise.resolve({ projects: value });
        return answer(value as Answer<FakeProject[]>).then((projects) => ({ projects }));
      },
    },
    agents: {
      ref: (id: string) => ({
        timeline: {
          refetch: async (options: unknown) => {
            state.calls.timeline++;
            return state.timeline(id, options);
          },
        },
        respondToPermission: async (response: unknown) => {
          state.calls.permission++;
          state.permissionResponses.push(response);
        },
      }),
    },
  };
  // The plugin types this as PaseoApi; tests only need these calls.
  return { state, paseo: paseo as never };
}

/** A workspace record as Paseo 0.22 sends it for a project. */
export function projectWorkspace(projectId: string, root: string, name = path.basename(root)): FakeWorkspace {
  return { projectId, projectDisplayName: name, projectRootPath: root, title: null, name: "main" };
}

/** A standalone workspace for a client that opted into projectless workspaces. */
export function standaloneWorkspace(): FakeWorkspace {
  return { projectId: null, projectDisplayName: null, projectRootPath: null, title: "Scratch", name: "scratch" };
}

/** A tool context like Paseo passes to execute. */
export function toolContext(paseo: never, agent: Partial<{ id: string; workspaceId: string | null; cwd: string; title: string | null }> = {}) {
  return {
    agent: {
      id: agent.id ?? "agent-1",
      workspaceId: agent.workspaceId === undefined ? "ws-a" : agent.workspaceId,
      parentAgentId: null,
      provider: "claude",
      cwd: agent.cwd ?? home,
      title: agent.title === undefined ? "Main" : agent.title,
      background: false,
      metadata: {},
    },
    paseo,
    notifications: { send: async () => ({ status: "sent" }) },
    signal: new AbortController().signal,
  } as never;
}

/** Runs a tool the way Paseo does: validate the input, call execute, and turn a throw into an error result. */
export async function callTool(
  tool: { input: { parse(value: unknown): unknown }; execute(input: never, context: never): unknown },
  input: unknown,
  context: never,
): Promise<{ text?: string; isError?: boolean; structuredContent?: unknown }> {
  try {
    return (await tool.execute(tool.input.parse(input) as never, context)) as { text?: string };
  } catch (error) {
    return { isError: true, text: (error as Error).message };
  }
}

export interface FakeSettings {
  autoApproveTools: boolean;
  appendInstruction: boolean;
  captureAnswers: boolean;
  allowRemoval: boolean;
}

/** A fake plugin server that records hooks and serves settings that a test can change. */
export function fakeServer(initial: Partial<FakeSettings> = {}) {
  const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const listeners: ((state: unknown) => void)[] = [];
  let values: FakeSettings = { autoApproveTools: true, appendInstruction: true, captureAnswers: true, allowRemoval: true, ...initial };
  const server = {
    addHook: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    registerSettings: () => ({
      read: async () => ({ status: "ready", values }),
      subscribe: (listener: (state: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    }),
  } as never;
  const setSettings = (patch: Partial<FakeSettings>) => {
    values = { ...values, ...patch };
    for (const listener of listeners) listener({ status: "ready", values });
  };
  return { server, hooks, setSettings };
}
