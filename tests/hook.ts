// The session hook: which agents get the tools and instruction, the project check, and staging.
import { checkStoreRoot, done, eq, fakePaseo, ok, projectsJson, projectWorkspace, root, standaloneWorkspace, storeFolders } from "./env";

const store = await import(root + "/server/store.ts");
const hook = await import(root + "/server/hook.ts");
const rollout = await import(root + "/server/rollout.ts");
const settingsModule = await import(root + "/server/settings.ts");
const shared = await import(root + "/shared/artifacts.ts");
const project = await import(root + "/server/project.ts");
checkStoreRoot(store.STORE_ROOT);
eq(rollout.ROLLOUT_FILE.startsWith(store.STORE_ROOT), true, "rollout file lives in the temp store");

// The instruction text of 1.2.0, so sessions outside a staged rollout see exactly what they did.
const OLD_INSTRUCTION =
  "Project artifacts: always save every standalone deliverable you give me (research notes, a report, a written summary I asked for, an image, a chart, a spreadsheet, a PDF) with the artifacts_save tool, without being asked, so it shows up in the Artifacts tab, shared by every workspace of this project. Don't save source code, tests, project docs, or progress and status updates about the work itself; keep code and docs in the repository as usual. Pass `content` for Markdown or text, or `path` for a file you already generated. The tool may be listed with a prefix (for example from Paseo's MCP server), and you may need to look it up by name before you first use it. Use artifacts_list and artifacts_read to find and reuse deliverables from other agents in this project.";
eq(shared.outputInstructions(), OLD_INSTRUCTION, "default instruction is unchanged");
ok(shared.outputInstructions({ canRemove: true }).startsWith(OLD_INSTRUCTION) && /artifacts_remove/.test(shared.outputInstructions({ canRemove: true })), "removal adds one part");

// --- A fake server that records hooks and serves settings.
const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const listeners: ((state: unknown) => void)[] = [];
let values = { autoApproveTools: true, appendInstruction: true, captureAnswers: true, allowRemoval: true };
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
function setSettings(patch: Partial<typeof values>) {
  values = { ...values, ...patch };
  for (const listener of listeners) listener({ status: "ready", values });
}

const { state, paseo } = fakePaseo();
state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
state.workspaces.set("ws-alone-1", null);
state.workspaces.set("ws-alone-2", standaloneWorkspace());

hook.registerSessionHook(server);
const open = hooks.get("agent.open.before")!;
type Result = { tools: { name: string }[]; appendSystemPrompt?: string[] } | undefined;
const request = (over: Record<string, unknown> = {}) => ({
  agentId: "agent-1",
  workspaceId: "ws-shop",
  provider: "claude",
  cwd: "/work/shop",
  title: null,
  background: false,
  labels: {},
  metadata: {},
  tools: [],
  mcpServers: {},
  reason: "create",
  purpose: "interactive",
  env: {},
  appendSystemPrompt: ["from another plugin"],
  ...over,
});
const run = (over: Record<string, unknown> = {}) => open({ request: request(over) }, { paseo }) as Promise<Result>;
const names = (result: Result) => result?.tools.map((tool) => tool.name) ?? null;

// --- Settings not read yet: no removal tool, whatever the default.
let result = await run();
eq(names(result), ["artifacts_save", "artifacts_list", "artifacts_read"], "no removal before settings are read");
settingsModule.registerArtifactSettings(server);
await new Promise((resolve) => setTimeout(resolve, 0));

// --- A project workspace gets every tool and the instruction.
result = await run();
eq(names(result), ["artifacts_save", "artifacts_list", "artifacts_read", "artifacts_remove"], "project workspace tools");
eq(result!.appendSystemPrompt![0], "from another plugin", "keeps earlier instructions");
ok(/artifacts_remove/.test(result!.appendSystemPrompt![1]), "instruction mentions removal");

// --- Workspaces without a project get nothing: no tools, no instruction.
eq(await run({ workspaceId: "ws-alone-1", cwd: "/home/me/.paseo/workspaces/ws-alone-1" }), undefined, "standalone (hidden) workspace");
eq(await run({ workspaceId: "ws-alone-2", cwd: "/home/me/.paseo/workspaces/ws-alone-2" }), undefined, "standalone (projectId null) workspace");
eq(await run({ background: true }), undefined, "background agents are skipped");
eq(await run({ purpose: "history" }), undefined, "history opens are skipped");
eq(await run({ workspaceId: null }), undefined, "no workspace id");

// --- A failed lookup still adds the tools, within the time budget.
state.workspaces.set("ws-down", new Error("socket closed"));
eq(names(await run({ workspaceId: "ws-down" }))?.length, 4, "lookup error: tools still added");
state.workspaces.set("ws-hang", "hang");
const started = Date.now();
eq(names(await run({ workspaceId: "ws-hang" }))?.length, 4, "lookup timeout: tools still added");
const waited = Date.now() - started;
ok(waited >= hook.HOOK_LOOKUP_TIMEOUT_MS - 50 && waited < hook.HOOK_LOOKUP_TIMEOUT_MS + 1000, `hook waits at most its budget (${waited} ms)`);

// --- Many agents opening at once ask Paseo once.
project.resetProjectCaches();
const refreshes = state.calls.refresh;
await Promise.all(Array.from({ length: 20 }, (_, i) => run({ agentId: `agent-${i}` })));
eq(state.calls.refresh - refreshes, 1, "one lookup for 20 agent opens in one workspace");

// --- Settings: removal off, instruction off.
setSettings({ allowRemoval: false });
result = await run();
eq(names(result), ["artifacts_save", "artifacts_list", "artifacts_read"], "removal setting off");
eq(result!.appendSystemPrompt![1], OLD_INSTRUCTION, "instruction without removal");
setSettings({ allowRemoval: true, appendInstruction: false });
result = await run();
eq(result!.appendSystemPrompt, ["from another plugin"], "instruction setting off");
setSettings({ appendInstruction: true });

// --- Staged rollout: only listed workspaces get the new behavior; the rest keep 1.2.0's.
rollout.setRollout({ workspaceIds: ["ws-staged"], cwdPrefixes: ["/work/staged-dir"] });
const lookupsBefore = state.calls.refresh + state.calls.list;
result = await run({ workspaceId: "ws-alone-1", cwd: "/home/me/.paseo/workspaces/ws-alone-1" });
eq(names(result), ["artifacts_save", "artifacts_list", "artifacts_read"], "unstaged: earlier tools, even without a project");
eq(result!.appendSystemPrompt![1], OLD_INSTRUCTION, "unstaged: earlier instruction");
eq(state.calls.refresh + state.calls.list, lookupsBefore, "unstaged: no lookup at agent open");
eq(await run({ workspaceId: "ws-alone-2", cwd: "/work/staged-dir/sub" }), undefined, "staged by cwd prefix: project check applies");
state.workspaces.set("ws-staged", projectWorkspace("p-shop", "/work/shop"));
eq(names(await run({ workspaceId: "ws-staged", cwd: "/elsewhere" }))?.length, 4, "staged by workspace id");
ok(!rollout.isStaged("ws-x", "/work/staged-dir-other", { workspaceIds: [], cwdPrefixes: ["/work/staged-dir"] }), "prefix matches whole folders only");
rollout.setRollout(rollout.parseRollout(null));

// --- Rollout file parsing.
eq(rollout.parseRollout(null), { workspaceIds: null, cwdPrefixes: null }, "no file: everywhere");
eq(rollout.parseRollout('{"workspaceIds":["a"]}'), { workspaceIds: ["a"], cwdPrefixes: [] }, "workspace list");
eq(rollout.parseRollout("{broken"), { workspaceIds: [], cwdPrefixes: [] }, "broken file: nowhere");
eq(rollout.parseRollout('{"cwdPrefixes":"/x"}'), { workspaceIds: [], cwdPrefixes: [] }, "wrong type: nowhere");
eq(rollout.parseRollout("[]"), { workspaceIds: [], cwdPrefixes: [] }, "array: nowhere");
ok(rollout.isStaged("ws", "/x", rollout.parseRollout(null)), "everywhere stages any workspace");
ok(!rollout.isStaged("ws", "/x", rollout.parseRollout("{}")), "an empty file stages nothing");

// --- The hook never writes to the store.
eq(storeFolders(store.STORE_ROOT), [], "no store folders from agent opens");
eq(projectsJson(store.STORE_ROOT), {}, "no projects.json from agent opens");

done("hook");
