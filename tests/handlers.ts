// Panel RPCs, the change watch, attachment search and permission answers.
import { advance, checkStoreRoot, done, eq, fakePaseo, fakeServer, ok, projectWorkspace, rejection, root, sleep, standaloneWorkspace, storeFolders } from "./env";

const store = await import(root + "/server/store.ts");
const handlers = await import(root + "/server/handlers.ts");
const attach = await import(root + "/server/attach.ts");
const permissions = await import(root + "/server/permissions.ts");
const settingsModule = await import(root + "/server/settings.ts");
const project = await import(root + "/server/project.ts");
checkStoreRoot(store.STORE_ROOT);

const { state, paseo } = fakePaseo();
state.projects = [
  { projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" },
  { projectId: "p-blog", projectKey: "remote:github.com/acme/blog", projectDisplayName: "blog", projectCustomName: "Company blog", projectRootPath: "/work/blog" },
];
state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
state.workspaces.set("ws-blog", projectWorkspace("p-blog", "/work/blog"));
state.workspaces.set("ws-alone-1", null);
state.workspaces.set("ws-alone-2", standaloneWorkspace());
const ctx = { paseo } as never;
const agent = { id: "agent-1", title: "Main", provider: "claude" };
const shop = project.slugFor("remote:github.com/acme/shop");
const blog = project.slugFor("remote:github.com/acme/blog");

// --- List: ready for a project, unavailable as data for a workspace without one.
const empty = await handlers.handleList({ workspaceId: "ws-shop" }, ctx);
eq([empty.status, empty.status === "ready" && empty.projectName, empty.status === "ready" && empty.artifacts.length], ["ready", "shop", 0], "empty project list");
const saved = await store.saveArtifact({ storeKey: shop, title: "Plan", content: "# Plan", agent, workspace: { id: "ws-shop", name: "main" } });
const scratch = await store.saveArtifact({ storeKey: shop, title: "Scratch", content: "tmp", agent, workspace: { id: "ws-shop", name: "main" } });
await store.removeArtifacts(shop, [scratch.id], { agentId: "agent-1", agentTitle: "Main", provider: "claude", workspaceName: "main", reason: "temp" });
const listed = await handlers.handleList({ workspaceId: "ws-shop" }, ctx);
ok(listed.status === "ready" && listed.artifacts.length === 1 && listed.removed.length === 1 && listed.removed[0].removal.reason === "temp", "list has live and removed");
for (const workspaceId of ["ws-alone-1", "ws-alone-2"]) {
  const result = await handlers.handleList({ workspaceId }, ctx);
  ok(result.status === "unavailable" && result.message.length > 20, `${workspaceId}: unavailable (${result.status === "unavailable" ? result.reason : "?"})`);
}
state.workspaces.set("ws-down", new Error("socket closed"));
const down = await rejection(handlers.handleList({ workspaceId: "ws-down" }, ctx));
ok(down && /socket closed/.test(down.message) && /Try again/.test(down.message), "a failed lookup is an error the panel can retry");

// --- Other RPCs explain a missing project.
for (const call of [
  () => handlers.handlePreview({ workspaceId: "ws-alone-2", id: saved.id }, ctx),
  () => handlers.handleChatText({ workspaceId: "ws-alone-2", id: saved.id, withText: true }, ctx),
  () => handlers.handleDelete({ workspaceId: "ws-alone-2", id: saved.id }, ctx),
  () => handlers.handleRestore({ workspaceId: "ws-alone-2", id: scratch.id }, ctx),
]) {
  const error = await rejection(call());
  ok(error && /no project/.test(error.message), `RPC without a project: ${error?.message}`);
}
const preview = await handlers.handlePreview({ workspaceId: "ws-shop", id: saved.id }, ctx);
eq(preview, { kind: "markdown", text: "# Plan", truncated: false }, "preview in a project");

// --- Restore through the RPC.
// Another project first, while the artifact is still removed, so the project scope is what stops it.
eq(await handlers.handleRestore({ workspaceId: "ws-blog", id: scratch.id }, ctx), { status: "gone" }, "restore from another project does nothing");
const stillRemoved = await handlers.handleList({ workspaceId: "ws-shop" }, ctx);
ok(stillRemoved.status === "ready" && stillRemoved.removed.some((record: { id: string }) => record.id === scratch.id), "still in the project's Recently removed");
eq(await handlers.handleRestore({ workspaceId: "ws-shop", id: scratch.id }, ctx), { status: "restored" }, "restore RPC");
eq(await handlers.handleRestore({ workspaceId: "ws-shop", id: scratch.id }, ctx), { status: "gone" }, "second restore reports it's no longer there");

// --- Watch: pushes for its own project only, never for a workspace without one.
function watch(workspaceId: string) {
  const pushes: unknown[] = [];
  const controller = new AbortController();
  handlers.handleWatch({ workspaceId }, { paseo, push: async (event: unknown) => void pushes.push(event), signal: controller.signal } as never);
  return { pushes, stop: () => controller.abort() };
}
const shopWatch = watch("ws-shop");
const aloneWatch = watch("ws-alone-2");
await store.saveArtifact({ storeKey: blog, title: "Post", content: "post", agent, workspace: { id: "ws-blog", name: "main" } });
await sleep(20);
eq([shopWatch.pushes.length, aloneWatch.pushes.length], [0, 0], "another project's change pushes nothing");
await store.saveArtifact({ storeKey: shop, title: "Plan 2", content: "plan", agent, workspace: { id: "ws-shop", name: "main" } });
await sleep(20);
eq([shopWatch.pushes.length, aloneWatch.pushes.length], [1, 0], "own change pushes; no-project watch stays quiet");
const downWatch = watch("ws-down");
await store.saveArtifact({ storeKey: blog, title: "Post 2", content: "post", agent, workspace: { id: "ws-blog", name: "main" } });
await sleep(20);
eq(downWatch.pushes.length, 1, "a failed lookup pushes, so the panel refetches");
shopWatch.stop();
aloneWatch.stop();
downWatch.stop();

const foldersBeforeWatch = storeFolders(store.STORE_ROOT);
eq(foldersBeforeWatch, [blog, shop].sort(), "only project folders exist");

// --- Attachment search: every project, named by the same key rule.
const search = await attach.handleSearch({ query: "" }, ctx);
const subtitles = search.items.map((item: { subtitle: string }) => item.subtitle.split(" · ")[0]);
ok(subtitles.includes("shop") && subtitles.includes("Company blog"), `search spans projects with names: ${[...new Set(subtitles)].join(", ")}`);
eq(search.items.filter((item: { title: string }) => item.title === "Scratch").length, 1, "restored artifact is searchable again");
await store.removeArtifacts(shop, [scratch.id], { agentId: null, agentTitle: null, provider: null, workspaceName: null, reason: null });
eq(
  (await attach.handleSearch({ query: "scratch" }, ctx)).items.length,
  0,
  "removed artifacts are not offered for attachment",
);

// --- On a host without keys, search names a store by its root folder; null roots are skipped.
{
  const keyless = fakePaseo();
  keyless.state.projects = [
    { projectId: "p-old", projectDisplayName: "Old app", projectRootPath: "/work/old-app" },
    { projectId: "p-null", projectDisplayName: "Broken", projectRootPath: null as unknown as string },
  ];
  const oldSlug = project.slugFor("path:/work/old-app");
  await store.saveArtifact({ storeKey: oldSlug, title: "Legacy note", content: "x", agent, workspace: { id: null, name: null } });
  advance(31_000);
  const items = (await attach.handleSearch({ query: "legacy" }, { paseo: keyless.paseo } as never)).items;
  eq(items.map((item: { subtitle: string }) => item.subtitle.split(" · ")[0]), ["Old app"], "keyless host: named by root folder");
  ok(!storeFolders(store.STORE_ROOT).some((name) => /null|undefined/.test(name)), "no null folder from search");
}

// --- Permissions: removal is never answered automatically.
const request = (name: string) => ({ id: "req-1", kind: "tool", name, title: undefined, description: undefined, detail: undefined, metadata: {}, actions: [] });
ok(permissions.isOwnToolRequest(request("mcp__paseo__artifacts_save") as never), "save is ours");
ok(!permissions.isOwnToolRequest(request("mcp__paseo__artifacts_remove") as never), "remove is not auto-approved");
ok(!permissions.isOwnToolRequest({ ...request("artifacts_remove"), metadata: { serverName: "paseo" } } as never), "remove by server name is not auto-approved");
ok(
  !permissions.isOwnToolRequest({ ...request("artifacts_remove"), metadata: { serverName: "paseo" }, description: 'Allow "artifacts_save"?' } as never),
  "remove that quotes an approved name in its description is not auto-approved",
);
ok(
  !permissions.isOwnToolRequest({ ...request("tool"), title: "Remove project artifacts", metadata: { rawRequest: { toolCall: { title: "Remove project artifacts" } } } } as never),
  "remove by title is not auto-approved",
);
// Newer hosts name the MCP server and tool. Only that identity counts when it's there.
ok(permissions.isOwnToolRequest({ ...request("anything"), mcp: { server: "paseo", tool: "artifacts_list" } } as never), "mcp identity: list is ours");
ok(!permissions.isOwnToolRequest({ ...request("mcp__paseo__artifacts_save"), mcp: { server: "paseo", tool: "artifacts_remove" } } as never), "mcp identity: remove wins over the name");
ok(!permissions.isOwnToolRequest({ ...request("mcp__paseo__artifacts_save"), mcp: { server: "other", tool: "artifacts_save" } } as never), "mcp identity: another server's tool");
const { server, hooks, setSettings } = fakeServer();
permissions.registerPermissionHook(server);
const permission = hooks.get("agent.permission.before")!;
const legacy = { paseo };
const current = { paseo, account: {}, origin: {} };
const ask = (request: unknown, context: unknown = current) => permission({ agent, request }, context);
const save = request("mcp__paseo__artifacts_save");
eq(await ask(save), undefined, "wait for the saved approval setting");
settingsModule.registerArtifactSettings(server);
await sleep(0);

const title = "Read project artifact";
const approval = {
  ...request("CodexMcpElicitation"),
  id: "req-2",
  metadata: { serverName: "paseo" },
  description: 'Allow the paseo MCP server to run tool "artifacts_save"?',
};
const byTitle = { ...request("other"), title, metadata: { rawRequest: { toolCall: { title, name: "paseo.artifacts_read" } } } };
for (const allowed of [
  save, approval, byTitle,
  { ...request("artifacts_list"), metadata: { serverName: "paseo" } },
  {
    ...request("read"),
    detail: { filePath: "paseo-artifacts_read" },
    metadata: { rawRequest: { toolCall: { _meta: { tool_name: "paseo__artifacts_read" } } } },
  },
  ...["artifacts_save", "artifacts_list", "artifacts_read"].map(tool => ({ ...request("tool"), mcp: { server: "paseo", tool } })),
]) {
  eq(await ask(allowed), { type: "allow" }, `decision for ${allowed.name}`);
}
for (const blocked of [
  request("mcp__paseo__artifacts_remove"), request("artifacts_save"), request("mcp__other__artifacts_save"),
  request("mcp__paseo__artifacts_save_extra"), request("/tmp/paseo.artifacts_save"),
  { ...save, kind: "question" }, { ...save, metadata: { serverName: "other" } },
  { ...save, mcp: { server: "paseo" } }, { ...save, mcp: { server: "other", tool: "artifacts_save" } },
  { ...save, mcp: { server: "paseo", tool: "artifacts_remove" } },
  { ...request("artifacts_remove"), mcp: { server: "paseo", tool: "artifacts_save" } },
  { ...approval, name: "shell" }, { ...approval, description: 'Delete "artifacts_save"?' },
  { ...request("edit"), detail: { filePath: "paseo.artifacts_save" } },
  { ...save, metadata: { rawRequest: { toolCall: { name: "other.artifacts_save" } } } },
  { ...byTitle, metadata: { rawRequest: { toolCall: { title } } } },
  { ...byTitle, metadata: { rawRequest: { toolCall: { title, name: "other.artifacts_read" } } } },
]) {
  for (const context of [legacy, current]) eq(await ask(blocked, context), undefined, `leave ${blocked.name} pending`);
}
setSettings({ autoApproveTools: false });
for (const context of [legacy, current]) eq(await ask(save, context), undefined, "approval disabled");
eq(state.calls.permission, 0, "no direct answers on decision hosts or for skipped requests");

setSettings({ autoApproveTools: true });
const actions = [{ id: "always", behavior: "allow" }, { id: "once", behavior: "allow" }];
eq(await ask({ ...save, actions }, legacy), undefined, "legacy hook returns no decision");
eq(state.permissionResponses, [{ requestId: save.id, response: { behavior: "allow", selectedActionId: "once" } }], "one legacy answer");
eq(await ask(approval, legacy), undefined, "legacy approval by server and tool");
eq(state.permissionResponses[1], { requestId: approval.id, response: { behavior: "allow" } }, "plain allow without actions");

{
  // The project's key changed and its store hasn't moved yet: the next change anywhere moves it
  // on the server, like 1.2.0's watch did, even if the panel closes before it refetches.
  const { state: movedState, paseo: movedPaseo } = fakePaseo();
  movedState.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop-moved", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  movedState.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
  project.resetProjectCaches();
  await project.resolveProject(paseo, "ws-shop");
  project.resetProjectCaches();
  const pushes: unknown[] = [];
  const controller = new AbortController();
  handlers.handleWatch({ workspaceId: "ws-shop" }, { paseo: movedPaseo, push: async (event: unknown) => void pushes.push(event), signal: controller.signal } as never);
  await store.saveArtifact({ storeKey: blog, title: "Post 3", content: "post", agent, workspace: { id: "ws-blog", name: "main" } });
  await sleep(20);
  controller.abort();
  ok(pushes.length >= 1, `a pending store move pushes on any change (${pushes.length})`);
  const movedSlug = project.slugFor("remote:github.com/acme/shop-moved");
  eq(await store.knownProjectSlug("p-shop"), movedSlug, "the watch moved the store");
  ok(!storeFolders(store.STORE_ROOT).includes(shop) && storeFolders(store.STORE_ROOT).includes(movedSlug), "the old slug is free");
  project.resetProjectCaches();
}

done("handlers");
