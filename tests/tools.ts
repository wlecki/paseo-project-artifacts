// Agent tools: normal use, removal, and workspaces without a project.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  callTool,
  checkStoreRoot,
  done,
  eq,
  fakePaseo,
  fakeServer,
  home,
  ok,
  projectsJson,
  projectWorkspace,
  root,
  standaloneWorkspace,
  storeFolders,
  toolContext,
} from "./env";

// Own folders for the agent's cwd, the temp dir and a file outside both, wherever the plugin lives.
const cwd = path.join(home, "cwd");
const outside = path.join(home, "outside");
for (const dir of [cwd, outside, path.join(home, "tmp")]) mkdirSync(dir, { recursive: true });
process.env.TMPDIR = path.join(home, "tmp");

const store = await import(root + "/server/store.ts");
const tools = await import(root + "/server/tools.ts");
const settingsModule = await import(root + "/server/settings.ts");
checkStoreRoot(store.STORE_ROOT);
const { server, setSettings } = fakeServer();
settingsModule.registerArtifactSettings(server);
await new Promise((resolve) => setTimeout(resolve, 0));
const { saveArtifactTool: save, listArtifactsTool: list, readArtifactTool: read, removeArtifactTool: remove } = tools;

const { state, paseo } = fakePaseo();
state.projects = [
  { projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" },
  { projectId: "p-blog", projectKey: "remote:github.com/acme/blog", projectDisplayName: "blog", projectRootPath: "/work/blog" },
];
state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
state.workspaces.set("ws-shop-2", { ...projectWorkspace("p-shop", "/work/shop"), name: "feature" });
state.workspaces.set("ws-blog", projectWorkspace("p-blog", "/work/blog"));
state.workspaces.set("ws-alone-1", null);
state.workspaces.set("ws-alone-2", standaloneWorkspace());

const shopAgent = toolContext(paseo, { id: "agent-shop", workspaceId: "ws-shop", cwd });
const shopOther = toolContext(paseo, { id: "agent-shop-2", workspaceId: "ws-shop-2", cwd, title: "Helper" });
const blogAgent = toolContext(paseo, { id: "agent-blog", workspaceId: "ws-blog", cwd });

// --- Session tool sets: removal only when allowed, and never in the auto-approve list.
eq(tools.artifactTools.map((tool: { name: string }) => tool.name), ["artifacts_save", "artifacts_list", "artifacts_read"], "auto-approvable tools");
eq(tools.sessionTools({ canRemove: true }).map((tool: { name: string }) => tool.name).at(-1), "artifacts_remove", "remove when allowed");
eq(tools.sessionTools({ canRemove: false }).length, 3, "no remove when not allowed");

// --- Save, list, read, replace in a normal project.
let r = await callTool(save, { title: "Market research", content: "# Research\n\nNotes." }, shopAgent);
ok(!r.isError && /Saved artifact art_/.test(r.text!), "save: " + r.text?.split("\n")[0]);
const savedId = (r.structuredContent as { id: string }).id;
r = await callTool(list, {}, shopAgent);
ok(/Market research/.test(r.text!) && /by you/.test(r.text!), "list marks the caller's own artifact");
r = await callTool(list, {}, shopOther);
ok(/Market research/.test(r.text!) && /by Main/.test(r.text!) && /in workspace "main"/.test(r.text!), "another workspace of the project sees it");
r = await callTool(read, { id: savedId }, shopOther);
ok(/# Research\n\nNotes\./.test(r.text!), "read returns the text");
r = await callTool(save, { title: "Market research", content: "# Research\n\nMore notes.", replace_id: savedId }, shopAgent);
ok(!r.isError && (r.structuredContent as { id: string }).id === savedId, "replace keeps the id");
r = await callTool(read, { id: savedId }, shopAgent);
ok(/More notes/.test(r.text!), "read sees the replacement");
writeFileSync(path.join(cwd, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
writeFileSync(path.join(outside, "secret.txt"), "not for artifacts");
r = await callTool(save, { title: "Chart", path: "chart.png" }, shopAgent);
ok(!r.isError && /image/.test(r.text!), "save copies a file from the working directory");
const chartId = (r.structuredContent as { id: string }).id;
r = await callTool(save, { title: "Secret", path: path.join(outside, "secret.txt") }, shopAgent);
ok(r.isError && /outside your working directory/.test(r.text!), "save refuses files outside cwd and temp");

// --- Separate projects stay separate.
r = await callTool(list, {}, blogAgent);
eq(r.text, "No artifacts saved in this project yet.", "another project sees nothing");
r = await callTool(read, { id: savedId }, blogAgent);
ok(r.isError && /No artifact/.test(r.text!), "another project can't read it by id");

// --- Remove: scoped to the caller's project, reported, and restorable.
r = await callTool(remove, { ids: [savedId], reason: "not mine" }, blogAgent);
ok(r.isError && /Nothing was removed/.test(r.text!) && /Not found in this project/.test(r.text!), "removal from another project does nothing");
r = await callTool(list, {}, shopAgent);
ok(/Market research/.test(r.text!), "still there after the other project's attempt");
const shopSlug = (await import(root + "/server/project.ts")).slugFor("remote:github.com/acme/shop");
const events: string[] = [];
const stop = store.onAnyStoreChange((key: string) => events.push(key));
r = await callTool(remove, { ids: [savedId, chartId], reason: "temporary research for the refactor" }, shopAgent);
stop();
ok(!r.isError && /Removed 2 artifacts/.test(r.text!) && /Recently removed for 30 days/.test(r.text!), "remove: " + r.text?.split("\n")[0]);
eq(events, [shopSlug], "one change event for the project's store");
r = await callTool(list, {}, shopAgent);
eq(r.text, "No artifacts saved in this project yet.", "removed artifacts leave the list");
r = await callTool(read, { id: savedId }, shopAgent);
ok(r.isError && /was removed/.test(r.text!), "read of a removed artifact says where it went");
const removed = (await store.listWithRemoved(shopSlug)).removed;
eq(
  removed.map((record: { removal: { agentTitle: string; workspaceName: string; reason: string } }) => [record.removal.agentTitle, record.removal.workspaceName, record.removal.reason]),
  [["Main", "main", "temporary research for the refactor"], ["Main", "main", "temporary research for the refactor"]],
  "removal records who, where and why",
);
ok(!remove.input.safeParse({ ids: [], reason: "x" }).success, "remove needs at least one id");
const idsOf = (count: number) => Array.from({ length: count }, (_, i) => `art_limit${String(i).padStart(6, "0")}`);
ok(remove.input.safeParse({ ids: idsOf(50), reason: "x" }).success, "remove takes 50 ids");
ok(!remove.input.safeParse({ ids: idsOf(51), reason: "x" }).success, "remove refuses 51 ids");
ok(!remove.input.safeParse({ ids: ["art_abcdefgh"] }).success, "remove needs a reason");
ok(!remove.input.safeParse({ ids: ["../etc"], reason: "x" }).success, "remove validates ids");

// --- Duplicates, a blank reason, cancellation, and the setting turned off during a session.
{
  r = await callTool(save, { title: "Dup", content: "dup" }, shopAgent);
  const dupId = (r.structuredContent as { id: string }).id;
  r = await callTool(remove, { ids: [dupId, dupId], reason: "duplicate" }, shopAgent);
  ok(!r.isError && /Removed 1 artifact /.test(r.text!) && !/Not found/.test(r.text!), "duplicate ids count once: " + r.text?.split("\n")[0]);
  eq((r.structuredContent as { removed: string[] }).removed, [dupId], "one id reported");

  r = await callTool(save, { title: "Keep", content: "keep" }, shopAgent);
  const keepId = (r.structuredContent as { id: string }).id;
  r = await callTool(remove, { ids: [keepId], reason: "   " }, shopAgent);
  ok(r.isError && /reason/.test(r.text!), "blank reason refused");

  const controller = new AbortController();
  controller.abort();
  const canceled = { ...(shopAgent as object), signal: controller.signal } as never;
  r = await callTool(remove, { ids: [keepId], reason: "cleanup" }, canceled);
  ok(r.isError, "canceled removal is an error");

  setSettings({ allowRemoval: false });
  r = await callTool(remove, { ids: [keepId], reason: "cleanup" }, shopAgent);
  ok(r.isError && /turned off/.test(r.text!), "removal refused once the setting is off");
  setSettings({ allowRemoval: true });

  r = await callTool(list, {}, shopAgent);
  ok(/Keep/.test(r.text!), "artifact still listed after the refused removals");
}

// --- Workspaces without a project: every tool returns an error the agent can act on, and nothing is written.
const foldersBefore = storeFolders(store.STORE_ROOT);
const mappingBefore = projectsJson(store.STORE_ROOT);
for (const workspaceId of ["ws-alone-1", "ws-alone-2"]) {
  const context = toolContext(paseo, { id: `agent-${workspaceId}`, workspaceId, cwd });
  for (const [tool, input] of [
    [save, { title: "Report", content: "# Report" }],
    [list, {}],
    [read, { id: "art_abcdefgh" }],
    [remove, { ids: ["art_abcdefgh"], reason: "cleanup" }],
  ] as const) {
    const result = await callTool(tool, input, context);
    ok(
      result.isError && /reply instead/.test(result.text!) && !/null|undefined/.test(result.text!),
      `${tool.name} in ${workspaceId}: ${result.text}`,
    );
  }
}
const noWorkspace = await callTool(save, { title: "Report", content: "x" }, toolContext(paseo, { workspaceId: null }));
ok(noWorkspace.isError && /not in a Paseo workspace/.test(noWorkspace.text!), "agent outside a workspace");
eq(storeFolders(store.STORE_ROOT), foldersBefore, "no folders created for standalone workspaces");
eq(projectsJson(store.STORE_ROOT), mappingBefore, "projects.json unchanged");

// --- Replacing another agent's artifact tells the agent where the old version went.
{
  const blogHelper = toolContext(paseo, { id: "agent-blog-2", workspaceId: "ws-blog", cwd, title: "Editor" });
  let saved = await callTool(save, { title: "Post draft", content: "v1" }, blogAgent);
  const draftId = (saved.structuredContent as { id: string }).id;
  saved = await callTool(save, { title: "Post draft", content: "v2", replace_id: draftId }, blogAgent);
  ok(!saved.isError && !/previous version/.test(saved.text!), "replacing your own artifact mentions no kept version");
  saved = await callTool(save, { title: "Post draft", content: "v3", replace_id: draftId }, blogHelper);
  const keptId = /kept as (art_\w+) under Recently removed for 30 days/.exec(saved.text ?? "")?.[1];
  ok(!saved.isError && (saved.structuredContent as { id: string }).id === draftId && keptId, "replacing another agent's artifact: " + saved.text?.split("\n").at(-1));
  const blogSlug = (await import(root + "/server/project.ts")).slugFor("remote:github.com/acme/blog");
  const { removed } = await store.listWithRemoved(blogSlug);
  eq(removed.map((record: { id: string; removal: { agentTitle: string; reason: string } }) => [record.id, record.removal.agentTitle, record.removal.reason]), [[keptId, "Editor", store.REPLACED_REASON]], "the old version is under Recently removed");
}

// --- A failed lookup is reported as temporary.
state.workspaces.set("ws-down", new Error("socket closed"));
r = await callTool(list, {}, toolContext(paseo, { workspaceId: "ws-down" }));
ok(r.isError && /socket closed/.test(r.text!) && /Try again/.test(r.text!), "transient failure: " + r.text);

done("tools");
