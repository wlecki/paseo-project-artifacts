// Project resolution: nullable records, standalone workspaces, caches, timeouts and keys.
import {
  advance,
  checkStoreRoot,
  deferred,
  done,
  eq,
  fakePaseo,
  ok,
  projectsJson,
  projectWorkspace,
  rejection,
  root,
  standaloneWorkspace,
  storeFolders,
  type FakeWorkspace,
} from "./env";

const store = await import(root + "/server/store.ts");
const project = await import(root + "/server/project.ts");
checkStoreRoot(store.STORE_ROOT);
const { ProjectUnavailableError } = project;
const TTL = 31_000;
const reset = () => project.resetProjectCaches();
const reasonOf = (error: Error | null) => (error instanceof ProjectUnavailableError ? error.reason : null);

// --- Golden slugs: computed with the 1.2.0 slugFor, so existing store folders keep their names.
eq(project.slugFor("remote:github.com/acme/shop"), "github.com_acme_shop-14dfd34d5a", "golden slug: remote key");
eq(project.slugFor("srv_TESTSERVER:/work/notes"), "srv_TESTSERVER_work_notes-7ba0f5d0c9", "golden slug: local key");
eq(project.slugFor("path:/work/legacy-app"), "work_legacy-app-a5f7642119", "golden slug: legacy path key");
eq(project.slugFor("remote:example.com/a b/c"), "example.com_a_b_c-62094428be", "golden slug: spaces");

// --- Invalid keys never get a slug.
for (const bad of ["path:null", "path:undefined", "path:", "path:relative/dir", "", "   ", "a\u0000b", null, undefined, 42]) {
  const error = await rejection(Promise.resolve().then(() => project.slugFor(bad as string)));
  ok(error && /Invalid project key/.test(error.message), `slugFor refuses ${JSON.stringify(bad)}`);
}
ok(project.isStorageKey("path:/work/x") && !project.isStorageKey("path:null"), "isStorageKey");
eq(project.storageKeyFor({ projectKey: "remote:x/y", projectRootPath: "/a" }, true), "remote:x/y", "storageKeyFor uses the key");
eq(project.storageKeyFor({ projectKey: undefined, projectRootPath: "/a" }, true), null, "no path fallback on a host with keys");
eq(project.storageKeyFor({ projectKey: "", projectRootPath: "/a" }, false), "path:/a", "empty key counts as missing");
eq(project.storageKeyFor({ projectRootPath: null }, false), null, "null root gives no key");
eq(project.storageKeyFor({ projectRootPath: "null" }, false), null, "relative root gives no key");
eq(project.storageKeyFor({ projectKey: "path:null", projectRootPath: "/a" }, true), null, "an unusable key is no key");
ok(project.hostReportsKeys([{ projectKey: "path:null" }, {}]) && !project.hostReportsKeys([{ projectKey: "" }, null]), "hostReportsKeys");

// --- describeWorkspace reads every field at run time.
eq(project.describeWorkspace(null), { kind: "unavailable", reason: "no-workspace" }, "null workspace");
eq(project.describeWorkspace(undefined), { kind: "unavailable", reason: "no-workspace" }, "undefined workspace");
eq(project.describeWorkspace(standaloneWorkspace()), { kind: "unavailable", reason: "no-project" }, "projectId null");
eq(project.describeWorkspace({ projectId: 7 }), { kind: "unavailable", reason: "invalid-project" }, "projectId not a string");
eq(project.describeWorkspace({ projectId: "" }), { kind: "unavailable", reason: "invalid-project" }, "empty projectId");
eq(
  project.describeWorkspace({ projectId: "p1", projectDisplayName: null, projectRootPath: null, title: null, name: "w" }),
  { kind: "project", projectId: "p1", projectName: null, rootPath: null, workspaceName: "w" },
  "nullable name and root",
);

// --- Two unrelated standalone workspaces: no store, no folders, no projects.json entry.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  // Paseo 0.22 hides standalone workspaces from plugins (null), or a client that opted in sees projectId null.
  state.workspaces.set("ws-standalone-1", null);
  state.workspaces.set("ws-standalone-2", standaloneWorkspace());
  const before = storeFolders(store.STORE_ROOT);
  const one = await rejection(project.resolveProject(paseo, "ws-standalone-1"));
  const two = await rejection(project.resolveProject(paseo, "ws-standalone-2"));
  eq([reasonOf(one), reasonOf(two)], ["no-workspace", "no-project"], "standalone workspaces are unavailable");
  ok(!/null|undefined/.test(one!.message + two!.message), "messages don't leak null keys");
  eq(storeFolders(store.STORE_ROOT), before, "no folders for standalone workspaces");
  eq(projectsJson(store.STORE_ROOT), {}, "no projects.json entries for standalone workspaces");
  eq(await project.projectSlugs(paseo, "ws-standalone-1"), null, "projectSlugs is null without a project");
}

// --- A keyless host (older Paseo): the path fallback needs a listed project and a real root.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [
    { projectId: "p-legacy", projectDisplayName: "legacy", projectRootPath: "/work/legacy-app" },
    { projectId: "p-noroot", projectDisplayName: "noroot", projectRootPath: null as unknown as string },
  ];
  state.workspaces.set("ws-legacy", projectWorkspace("p-legacy", "/work/legacy-app"));
  state.workspaces.set("ws-noroot", { projectId: "p-noroot", projectDisplayName: "noroot", projectRootPath: null });
  state.workspaces.set("ws-unlisted", projectWorkspace("p-unlisted", "/work/unlisted"));
  const legacy = await project.resolveProject(paseo, "ws-legacy");
  eq([legacy.key, legacy.slug], ["path:/work/legacy-app", "work_legacy-app-a5f7642119"], "legacy path key keeps its slug");
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-noroot"))), "invalid-project", "null root: no path:null store");
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-unlisted"))), "project-gone", "unlisted project: no path fallback");
  ok(!storeFolders(store.STORE_ROOT).some((name) => /null|undefined/.test(name)), "no null or undefined folders");
  eq(Object.keys(projectsJson(store.STORE_ROOT)), ["p-legacy"], "only the valid project is mapped");
}

// --- Keyless host: workspace and project must agree on the root, and a stale list still gives the same key.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-legacy", projectDisplayName: "legacy", projectRootPath: "/work/legacy-app" }];
  state.workspaces.set("ws-legacy", projectWorkspace("p-legacy", "/work/legacy-app"));
  state.workspaces.set("ws-conflict", projectWorkspace("p-legacy", "/work/elsewhere"));
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, "ws-conflict"))), "invalid-project", "conflicting roots: no store");
  eq((await project.resolveIdentity(paseo, "ws-legacy")).key, "path:/work/legacy-app", "matching roots");
  advance(TTL);
  state.projects = "hang";
  const staleList = await rejection(project.resolveIdentity(paseo, "ws-legacy", 30));
  ok(staleList && !(staleList instanceof ProjectUnavailableError), "an expired list isn't reused when Paseo doesn't answer");
}

// --- A key Paseo reports but that can't be a store key: no store, and the host counts as keyed.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-bad", projectKey: "path:null", projectDisplayName: "bad", projectRootPath: "/work/bad" }];
  state.workspaces.set("ws-bad", projectWorkspace("p-bad", "/work/bad"));
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-bad"))), "invalid-project", "path:null key refused, no root fallback");
  ok(!storeFolders(store.STORE_ROOT).some((name) => /null|bad/.test(name)), "no folder for it");
}

// --- A host with keys: a project without one gets no store, rather than a forked path store.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [
    { projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" },
    { projectId: "p-keyless", projectDisplayName: "keyless", projectRootPath: "/work/keyless" },
  ];
  state.workspaces.set("ws-keyless", projectWorkspace("p-keyless", "/work/keyless"));
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-keyless"))), "invalid-project", "keyless project on a keyed host");
}

// --- Normal project, warm cache, then project loss.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
  const first = await project.resolveProject(paseo, "ws-shop");
  eq([first.key, first.slug, first.name, first.workspaceName], ["remote:github.com/acme/shop", "github.com_acme_shop-14dfd34d5a", "shop", "main"], "normal project");
  await project.resolveProject(paseo, "ws-shop");
  eq([state.calls.refresh, state.calls.list], [1, 1], "second lookup comes from the cache");

  // Paseo stops listing the workspace (archived, or it lost its project).
  state.workspaces.set("ws-shop", null);
  advance(TTL);
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-shop"))), "no-workspace", "confirmed loss after the cache expires");
  // Now Paseo doesn't answer at all. The stale project identity must not come back.
  state.workspaces.set("ws-shop", "hang");
  advance(TTL);
  const hung = await rejection(project.resolveProject(paseo, "ws-shop", 30));
  eq(reasonOf(hung), "no-workspace", "a timeout after a confirmed loss keeps the loss, not the old project");

  // The project is removed from Paseo while the workspace is still listed.
  reset();
  state.workspaces.set("ws-shop", projectWorkspace("p-shop", "/work/shop"));
  await project.resolveProject(paseo, "ws-shop");
  state.projects = [];
  advance(TTL);
  eq(reasonOf(await rejection(project.resolveProject(paseo, "ws-shop"))), "project-gone", "project removed from the list");
}

// --- Timeouts: a cold lookup fails as a transient error, then recovers.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  state.workspaces.set("ws-slow", "hang");
  const started = Date.now();
  const cold = await rejection(project.resolveIdentity(paseo, "ws-slow", 40));
  ok(cold && !(cold instanceof ProjectUnavailableError) && /timed out after \d+ ms/.test(cold.message), "cold timeout is transient");
  ok(Date.now() - started < 1000, "the timeout bounds the wait");
  ok(/Try again/.test(project.lookupFailureMessage(cold)), "transient message says to retry");
  // The hung request doesn't block the next one.
  state.workspaces.set("ws-slow", projectWorkspace("p-shop", "/work/shop"));
  const recovered = await project.resolveIdentity(paseo, "ws-slow", 40);
  eq(recovered.key, "remote:github.com/acme/shop", "recovers after a timeout");
  eq(state.calls.refresh, 2, "a new request after the hung one");

  // Warm cache + timeout: the last confirmed workspace answer is used, like 1.2.0, but an
  // expired project key is not: the key may have changed, so the lookup fails as temporary.
  advance(TTL);
  state.workspaces.set("ws-slow", "hang");
  const warm = await project.resolveIdentity(paseo, "ws-slow", 30);
  eq(warm.key, "remote:github.com/acme/shop", "a workspace timeout uses the last workspace answer");
  advance(TTL);
  state.projects = "hang";
  const expiredKey = await rejection(project.resolveIdentity(paseo, "ws-slow", 30));
  ok(expiredKey && !(expiredKey instanceof ProjectUnavailableError) && /Try again/.test(project.lookupFailureMessage(expiredKey)), "a list timeout after the key expired is a temporary error");

  // A late answer still fills the cache.
  reset();
  const late = deferred<FakeWorkspace | null>();
  state.workspaces.set("ws-late", late);
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  ok(await rejection(project.resolveIdentity(paseo, "ws-late", 20)), "late request times out first");
  late.resolve(projectWorkspace("p-shop", "/work/shop"));
  await late.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const refreshes = state.calls.refresh;
  eq((await project.resolveIdentity(paseo, "ws-late", 20)).projectId, "p-shop", "late answer cached");
  eq(state.calls.refresh, refreshes, "no new request after the late answer");

  // An older answer arriving after a newer one doesn't overwrite it.
  reset();
  const old = deferred<FakeWorkspace | null>();
  state.workspaces.set("ws-order", old);
  await rejection(project.resolveIdentity(paseo, "ws-order", 10));
  state.workspaces.set("ws-order", null);
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, "ws-order", 50))), "no-workspace", "newer answer: gone");
  old.resolve(projectWorkspace("p-shop", "/work/shop"));
  await old.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, "ws-order", 50))), "no-workspace", "stale late answer ignored");
}

// --- A slow older answer never beats a newer confirmed loss, for the workspace and for the list.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  const slowWorkspace = deferred<FakeWorkspace | null>();
  state.workspaces.set("ws-race", slowWorkspace);
  const patient = project.resolveIdentity(paseo, "ws-race", 5000);
  ok(await rejection(project.resolveIdentity(paseo, "ws-race", 10)), "an impatient caller times out and drops the slow request");
  state.workspaces.set("ws-race", null);
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, "ws-race", 50))), "no-workspace", "newer request: workspace gone");
  slowWorkspace.resolve(projectWorkspace("p-shop", "/work/shop"));
  eq(reasonOf(await rejection(patient)), "no-workspace", "the patient caller gets the newer loss, not the old project");

  reset();
  const slowList = deferred<unknown[]>();
  state.workspaces.set("ws-race", projectWorkspace("p-shop", "/work/shop"));
  state.projects = slowList as never;
  const patientList = project.resolveIdentity(paseo, "ws-race", 5000);
  ok(await rejection(project.resolveIdentity(paseo, "ws-race", 10)), "impatient caller drops the slow list");
  state.projects = [];
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, "ws-race", 50))), "project-gone", "newer list: project gone");
  slowList.resolve([{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }]);
  eq(reasonOf(await rejection(patientList)), "project-gone", "the patient caller gets the newer list");
}

// --- The workspace changes project while the list loads: the answer follows the newer workspace.
{
  reset();
  const { state, paseo } = fakePaseo();
  const list = deferred<unknown[]>();
  state.projects = list as never;
  state.workspaces.set("ws-switch", projectWorkspace("p-a", "/work/a"));
  const first = project.resolveIdentity(paseo, "ws-switch", 5000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  advance(TTL);
  state.workspaces.set("ws-switch", projectWorkspace("p-b", "/work/b"));
  const second = project.resolveIdentity(paseo, "ws-switch", 5000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  list.resolve([
    { projectId: "p-a", projectKey: "remote:example.com/a", projectDisplayName: "a", projectRootPath: "/work/a" },
    { projectId: "p-b", projectKey: "remote:example.com/b", projectDisplayName: "b", projectRootPath: "/work/b" },
  ]);
  eq([(await first).projectId, (await first).key], ["p-b", "remote:example.com/b"], "first caller ends on the newer project");
  eq((await second).projectId, "p-b", "second caller too");
}

// --- Same switch, but the fresh list only has the new project: no false "project gone".
{
  reset();
  const { state, paseo } = fakePaseo();
  const list = deferred<unknown[]>();
  state.projects = list as never;
  state.workspaces.set("ws-switch-2", projectWorkspace("p-a", "/work/a"));
  const first = project.resolveIdentity(paseo, "ws-switch-2", 5000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  advance(TTL);
  state.workspaces.set("ws-switch-2", projectWorkspace("p-b", "/work/b"));
  const second = project.resolveIdentity(paseo, "ws-switch-2", 5000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  list.resolve([{ projectId: "p-b", projectKey: "remote:example.com/b", projectDisplayName: "b", projectRootPath: "/work/b" }]);
  eq((await first).projectId, "p-b", "first caller ends on the new project instead of project-gone");
  eq((await second).projectId, "p-b", "second caller too");
}

// --- The key carries the number of the list answer it came from, for followProjectSlug.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }];
  state.workspaces.set("ws-seq", projectWorkspace("p-shop", "/work/shop"));
  const one = await project.resolveIdentity(paseo, "ws-seq");
  advance(TTL);
  const two = await project.resolveIdentity(paseo, "ws-seq");
  ok(two.keySeq > one.keySeq, `a newer list answer has a higher number (${one.keySeq} then ${two.keySeq})`);
  const ref = await project.resolveProject(paseo, "ws-seq");
  ok(typeof ref.owner.generation === "number" && ref.owner.projectId === "p-shop", "resolveProject returns a write ticket");
}

// --- One time budget for the whole lookup, not one per request.
{
  reset();
  const { state, paseo } = fakePaseo();
  const slow = deferred<FakeWorkspace | null>();
  state.workspaces.set("ws-budget", slow);
  state.projects = "hang";
  setTimeout(() => slow.resolve(projectWorkspace("p-shop", "/work/shop")), 150);
  const started = Date.now();
  const error = await rejection(project.resolveIdentity(paseo, "ws-budget", 200));
  const took = Date.now() - started;
  ok(error && /project list timed out/.test(error.message), "the list request runs out of the shared budget");
  ok(took < 320, `both lookups fit in one budget (${took} ms for 200 ms)`);
}

// --- Concurrent lookups share one request each.
{
  reset();
  const { state, paseo } = fakePaseo();
  const list = deferred<unknown[]>();
  state.projects = list as never;
  state.workspaces.set("ws-many", projectWorkspace("p-shop", "/work/shop"));
  const lookups = Array.from({ length: 10 }, () => project.resolveIdentity(paseo, "ws-many"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  list.resolve([{ projectId: "p-shop", projectKey: "remote:github.com/acme/shop", projectDisplayName: "shop", projectRootPath: "/work/shop" }]);
  const results = await Promise.all(lookups);
  ok(results.every((result) => result.key === "remote:github.com/acme/shop"), "all concurrent lookups resolve");
  eq([state.calls.refresh, state.calls.list], [1, 1], "one workspace request and one list request");
}

// --- A workspace that moves to another project follows Paseo's answer.
{
  reset();
  const { state, paseo } = fakePaseo();
  state.projects = [
    { projectId: "p-a", projectKey: "remote:example.com/a", projectDisplayName: "a", projectRootPath: "/work/a" },
    { projectId: "p-b", projectKey: "remote:example.com/b", projectDisplayName: "b", projectRootPath: "/work/b" },
  ];
  state.workspaces.set("ws-move", projectWorkspace("p-a", "/work/a"));
  eq((await project.resolveIdentity(paseo, "ws-move")).projectId, "p-a", "first project");
  state.workspaces.set("ws-move", projectWorkspace("p-b", "/work/b"));
  advance(TTL);
  eq((await project.resolveIdentity(paseo, "ws-move")).projectId, "p-b", "fresh answer wins over the first project seen");
}

// --- followProjectSlug refuses bad project ids and slugs before touching the disk.
{
  const before = storeFolders(store.STORE_ROOT);
  for (const bad of [null, undefined, "", "  ", 12]) {
    ok(await rejection(store.followProjectSlug(bad as string, "x-0123456789")), `followProjectSlug refuses projectId ${JSON.stringify(bad)}`);
  }
  ok(await rejection(store.followProjectSlug("p1", "..")), "followProjectSlug refuses ..");
  ok(await rejection(store.followProjectSlug("p1", "a/b")), "followProjectSlug refuses a path");
  eq(storeFolders(store.STORE_ROOT), before, "no folders after refused calls");
}

// --- Bad workspace ids never reach Paseo.
{
  reset();
  const { state, paseo } = fakePaseo();
  eq(reasonOf(await rejection(project.resolveIdentity(paseo, ""))), "no-workspace", "empty workspace id");
  eq(state.calls.refresh, 0, "no lookup for an empty id");
}

done("project");
