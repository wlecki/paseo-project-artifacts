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
const row = (seqStart: number, item: object, turnId = "turn-1") =>
  ({ seqStart, timestamp: new Date().toISOString(), turnId, item });
const message = (text: string) => ({ type: "assistant_message", text, messageId: "reply" });
const cursor = (seq: number) => ({ epoch: "history", seq });
const page = (entries: ReturnType<typeof row>[], hasOlder = false) => ({
  entries, hasOlder, epoch: "history", startCursor: entries.length ? cursor(entries[0].seqStart) : null,
});
const prompt = { type: "user_message", text: "Research the coffee market" };
state.timeline = async agentId => ({ agentId, ...page([row(1, prompt), row(2, message(reply))]) });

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

// A newer turn can start before the hook reads the tail. Only the requested turn counts.
const requests: unknown[] = [];
async function replay(...pages: (object | Error)[]) {
  requests.length = 0;
  state.timeline = async (agentId, options) => {
    requests.push(options);
    const next = pages.shift();
    if (!next) throw new Error("unexpected timeline read");
    if (next instanceof Error) throw next;
    return { agentId, ...next };
  };
  await turn("ws-shop");
  return store.listArtifacts(slug);
}
const edit = { type: "tool_call", detail: { type: "edit" } };
const document = reply.replace("Coffee market overview", "Market research");
const tail = page([row(20, message(document))], true);
const start = page([row(19, prompt)]);
const newer = page([row(21, edit, "turn-2"), row(22, message(reply), "turn-2")], true);
eq(await replay(page([])), [], "empty timeline");
eq(await replay(page(newer.entries)), [], "requested turn missing");
const fullPage = Array.from({ length: 199 }, (_, i) => row(i + 3, { type: "reasoning", text: "..." }));
fullPage.push(row(202, message(document)));
eq(await replay(page(fullPage, true), page([row(1, prompt), row(2, edit)])), [], "edit before a 200-row page rules out capture");
eq(await replay(newer, tail, page([row(18, prompt), row(19, edit)])), [], "older edit rules out capture");
eq(requests.length, 3, "read past the first matching page");

for (const [label, partial] of Object.entries({
  empty: page([]),
  missing: { ...start, hasOlder: true, startCursor: null },
  unknown: { ...start, hasOlder: undefined },
  disjoint: page([row(18, edit), row(19, prompt, "turn-0")]),
  repeated: { ...start, startCursor: cursor(20) },
  forward: { ...start, startCursor: cursor(21) },
  skipped: { ...start, startCursor: cursor(17) },
  overlap: page([row(19, prompt), row(20, prompt)]),
  stale: { ...start, staleCursor: true },
  reset: { ...start, reset: true },
  gap: { ...start, gap: true },
  epoch: { ...start, epoch: "changed", startCursor: { epoch: "changed", seq: 19 } },
  error: { ...start, error: "unavailable" },
  agent: { ...start, agentId: "another" },
  untagged: page([{ ...row(19, edit), turnId: undefined }]),
})) {
  eq(await replay(tail, partial), [], `skip incomplete turn (${label})`);
  eq(requests.length, 2, `stop paging (${label})`);
}

const failure = new Error("timeline unavailable");
console.error = (...args: unknown[]) => errors.push(args);
try {
  eq(await replay(tail, failure), [], "failed read never saves the partial reply");
} finally {
  console.error = originalError;
}
ok(errors.length === 1 && (errors[0] as unknown[]).includes(failure), "read failure logged once");
const long = Array.from({ length: 19 }, (_, i) => page([row(19 - i, prompt)], i < 18));
eq(await replay(tail, ...long), [], "skip a turn beyond the read budget");
ok(requests.length < 20, "bounded timeline reads");

const previous = page([row(16, edit, "turn-0")], true);
const first = page([row(17, prompt), row(18, message(document.slice(0, 90)))], true);
const last = page([row(19, message(document.slice(90, 150))), row(20, message(document.slice(150)))], true);
const captured = await replay(newer, last, first, previous);
eq(requests, [
  { direction: "tail", limit: 1, wholeTurns: true },
  ...[21, 19, 17].map(seq => ({ direction: "before", cursor: cursor(seq), limit: 1, wholeTurns: true })),
], "walk back to the previous turn and stop");
eq(captured.length, 1, "capture only the requested turn");
const file = await store.readPrefix(store.artifactFilePath(slug, captured[0]), 10000);
eq(file.buffer.toString("utf8"), document.trim() + "\n", "preserve message order within and across pages");

done("capture");
