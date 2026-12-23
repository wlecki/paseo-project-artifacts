// Reply capture: saved in a project, skipped quietly without one.
import { checkStoreRoot, done, eq, fakePaseo, ok, projectsJson, projectWorkspace, root, standaloneWorkspace, storeFolders } from "./env";

const store = await import(root + "/server/store.ts");
const capture = await import(root + "/server/capture.ts");
const settingsModule = await import(root + "/server/settings.ts");
const deliverable = await import(root + "/server/deliverable.ts");
const { slugFor } = await import(root + "/server/project.ts");
checkStoreRoot(store.STORE_ROOT);

const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const server = {
  addHook: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
    hooks.set(name, handler);
    return () => hooks.delete(name);
  },
  registerSettings: () => ({
    read: async () => ({
      status: "ready",
      values: { autoApproveTools: true, appendInstruction: true, captureAnswers: true, allowRemoval: true },
    }),
    subscribe: () => () => undefined,
  }),
} as never;
settingsModule.registerArtifactSettings(server);
capture.registerCaptureHook(server);
await new Promise((resolve) => setTimeout(resolve, 0));

const paragraph =
  "Specialty coffee demand keeps growing in mid-sized cities, where new cafes open faster than roasters can supply them. " +
  "Buyers care about traceable origins and steady quality, and they are willing to pay more for both when the story is clear. ";
const reply = [
  "# Coffee market overview",
  "",
  "## Demand",
  "",
  paragraph.repeat(3),
  "",
  "## Supply",
  "",
  paragraph.repeat(3),
  "",
  "## Outlook",
  "",
  paragraph.repeat(3),
].join("\n");
ok(deliverable.deliverableVerdict(reply, []).accept, "the sample reply reads like a document");

const { state, paseo } = fakePaseo();
state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
state.workspaces.set("ws-alone-1", null);
state.workspaces.set("ws-alone-2", standaloneWorkspace());
state.timeline = {
  entries: [
    { turnId: "turn-1", timestamp: new Date().toISOString(), item: { type: "user_message", text: "Research the coffee market" } },
    { turnId: "turn-1", timestamp: new Date().toISOString(), item: { type: "assistant_message", text: reply } },
  ],
  hasOlder: false,
  startCursor: null,
};

const after = hooks.get("agent.turn.after")!;
const turn = (workspaceId: string, agentId = "agent-1") =>
  after(
    {
      agent: { id: agentId, workspaceId, parentAgentId: null, provider: "claude", cwd: "/work", title: "Main", background: false, metadata: {} },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    },
    { paseo, signal: new AbortController().signal },
  );

// --- No project: nothing read, nothing written, nothing logged as an error.
const errors: unknown[] = [];
const originalError = console.error;
console.error = (...args: unknown[]) => errors.push(args);
await turn("ws-alone-1");
await turn("ws-alone-2");
console.error = originalError;
eq(state.calls.timeline, 0, "no timeline read without a project");
eq(errors, [], "no error logged for a workspace without a project");
eq(storeFolders(store.STORE_ROOT), [], "no folders");
eq(projectsJson(store.STORE_ROOT), {}, "no projects.json");

// --- A project workspace: the reply is saved as an auto artifact.
await turn("ws-shop");
const slug = slugFor("remote:github.com/acme/shop");
const saved = await store.listArtifacts(slug);
eq(saved.map((record: { title: string; origin: string }) => [record.title, record.origin]), [["Coffee market overview", "auto"]], "reply captured");
eq(storeFolders(store.STORE_ROOT), [slug], "only the project's folder");

// --- The same reply again is not saved twice.
await turn("ws-shop", "agent-2");
eq((await store.listArtifacts(slug)).length, 1, "same text not saved again");

// --- After an agent removes the captured reply, the same reply isn't captured again, even after a
// restart (a fresh capture module has no memory of recent hashes).
{
  const [captured] = await store.listArtifacts(slug);
  await store.removeArtifacts(slug, [captured.id], { agentId: "agent-1", agentTitle: "Main", provider: "claude", workspaceName: "main", reason: "temporary" });
  const restarted = await import(root + "/server/capture.ts?restart");
  const restartHooks = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  restarted.registerCaptureHook({
    addHook: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      restartHooks.set(name, handler);
      return () => restartHooks.delete(name);
    },
  } as never);
  ok(restarted !== capture, "a fresh capture module");
  await restartHooks.get("agent.turn.after")!(
    {
      agent: { id: "agent-3", workspaceId: "ws-shop", parentAgentId: null, provider: "claude", cwd: "/work", title: "Main", background: false, metadata: {} },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    },
    { paseo, signal: new AbortController().signal },
  );
  const after = await store.listWithRemoved(slug);
  eq([after.artifacts.length, after.removed.length], [0, 1], "removed reply not captured again");
}

done("capture");
