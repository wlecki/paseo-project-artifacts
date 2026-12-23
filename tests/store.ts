// The store: save, list, read, replace, key migration, and removal with restore.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { advance, checkStoreRoot, done, eq, home, ok, projectsJson, rejection, root, storeFolders } from "./env";

const store = await import(root + "/server/store.ts");
const { slugFor } = await import(root + "/server/project.ts");
checkStoreRoot(store.STORE_ROOT);

const agent = { id: "agent-1", title: "Main", provider: "claude" };
const workspace = { id: "ws-a", name: "main" };
const shop = slugFor("remote:github.com/acme/shop");
const other = slugFor("remote:github.com/acme/other");
const indexOf = (slug: string) => JSON.parse(readFileSync(path.join(store.STORE_ROOT, slug, "index.json"), "utf8"));
const changes: string[] = [];
store.onAnyStoreChange((key: string) => changes.push(key));

// --- Save, list, read, replace.
const first = await store.saveArtifact({ storeKey: shop, title: "Findings", content: "# Findings\n\nOne.", agent, workspace });
eq([first.filename, first.kind, first.origin], ["findings.md", "markdown", "tool"], "saved markdown record");
const file = store.artifactFilePath(shop, first);
eq(readFileSync(file, "utf8"), "# Findings\n\nOne.", "file content");
eq(changes.at(-1), shop, "save emits a change for its store");
const source = path.join(home, "chart.csv");
writeFileSync(source, "a,b\n1,2\n");
const copied = await store.saveArtifact({ storeKey: shop, title: "Chart data", sourcePath: source, agent, workspace });
eq([copied.filename, copied.kind, copied.sourcePath], ["chart.csv", "text", source], "copied file record");
const listed = await store.listArtifacts(shop);
eq(listed.map((record: { id: string }) => record.id).sort(), [first.id, copied.id].sort(), "list has both");
eq((await store.getArtifact(shop, first.id)).title, "Findings", "getArtifact");
const { buffer } = await store.readPrefix(file, 6);
eq(buffer.toString(), "# Find", "readPrefix caps the read");

const replaced = await store.saveArtifact({
  storeKey: shop,
  title: "Findings v2",
  content: "# Findings\n\nTwo.",
  replaceId: first.id,
  agent,
  workspace,
});
eq([replaced.id, replaced.createdAt, replaced.filename], [first.id, first.createdAt, "findings.md"], "replace keeps id, created time and name");
eq(readFileSync(store.artifactFilePath(shop, replaced), "utf8"), "# Findings\n\nTwo.", "replaced content");
eq((await store.listArtifacts(shop)).length, 2, "replace doesn't add a record");
ok(await rejection(store.saveArtifact({ storeKey: shop, title: "x", content: "x", replaceId: "art_doesnotexist1", agent, workspace })), "replace of a missing id fails");
eq(indexOf(shop).removed, undefined, "no removed list in index.json until something is removed");

// --- Replacing another agent's artifact keeps the old version under Recently removed.
{
  const handover = slugFor("remote:example.com/handover");
  const reviewer = { id: "agent-2", title: "Reviewer", provider: "codex" };
  const original = await store.saveArtifact({ storeKey: handover, title: "Plan", content: "v1", filename: "plan.md", agent, workspace });
  const { record, kept } = await store.storeArtifact({
    storeKey: handover,
    title: "Plan",
    content: "v2",
    replaceId: original.id,
    agent: reviewer,
    workspace: { id: "ws-b", name: "review" },
  });
  eq(record.id, original.id, "replacing another agent's artifact keeps the live id");
  eq(readFileSync(store.artifactFilePath(handover, record), "utf8"), "v2", "the live file is the new version");
  ok(kept && kept.id !== original.id, "the old version gets a new id");
  eq([kept.title, kept.filename, kept.agentId, kept.createdAt, kept.updatedAt], [original.title, original.filename, "agent-1", original.createdAt, original.updatedAt], "the old version keeps its record");
  eq([kept.removal.agentId, kept.removal.agentTitle, kept.removal.workspaceName, kept.removal.reason], ["agent-2", "Reviewer", "review", store.REPLACED_REASON], "the old version says who replaced it and why");
  eq(readFileSync(store.artifactFilePath(handover, kept), "utf8"), "v1", "the old file is kept under the new id");
  const listed = await store.listWithRemoved(handover);
  eq([listed.artifacts.map((a: { id: string }) => a.id), listed.removed.map((a: { id: string }) => a.id)], [[original.id], [kept.id]], "listed once live and once under removed");
  const own = await store.storeArtifact({ storeKey: handover, title: "Plan", content: "v3", replaceId: original.id, agent: reviewer, workspace });
  eq(own.kept, null, "an agent replacing its own artifact keeps nothing");
  eq((await store.listWithRemoved(handover)).removed.length, 1, "so nothing new under removed");
  eq(await store.restoreArtifact(handover, kept.id), "restored", "the old version can be restored");
  const restored = await store.listArtifacts(handover);
  eq(restored.map((a: { id: string }) => a.id).sort(), [original.id, kept.id].sort(), "both versions are live after the restore");
  eq(readFileSync(store.artifactFilePath(handover, restored.find((a: { id: string }) => a.id === kept.id)), "utf8"), "v1", "the restored file is the old version");

  // An artifact without a known author (rebuilt after a damaged index) is kept too.
  const doc = indexOf(handover);
  doc.artifacts = doc.artifacts.map((entry: { id: string }) => (entry.id === kept.id ? { ...entry, agentId: null } : entry));
  writeFileSync(path.join(store.STORE_ROOT, handover, "index.json"), JSON.stringify(doc));
  const unknown = await store.storeArtifact({ storeKey: handover, title: "Plan", content: "v4", replaceId: kept.id, agent, workspace });
  ok(unknown.kept !== null, "replacing an artifact with no known author keeps the old version");

  // The old file is gone (moved away by hand): the replace goes on and keeps nothing.
  const lost = await store.saveArtifact({ storeKey: handover, title: "Lost", content: "l1", agent, workspace });
  rmSync(store.artifactFilePath(handover, lost));
  const noFile = await store.storeArtifact({ storeKey: handover, title: "Lost", content: "l2", replaceId: lost.id, agent: reviewer, workspace });
  eq([noFile.record.id, noFile.kept], [lost.id, null], "no old file, no kept version");
  eq(readFileSync(store.artifactFilePath(handover, noFile.record), "utf8"), "l2", "and the replace still works");
  ok(!readdirSync(path.join(store.STORE_ROOT, handover, "files")).some((name) => name.includes(".staging-")), "no staging folder left");

  // Canceled while the old version was copied aside: nothing changes.
  {
    const textBefore = readFileSync(store.artifactFilePath(handover, await store.getArtifact(handover, original.id)), "utf8");
    const filesBefore = readdirSync(path.join(store.STORE_ROOT, handover, "files")).sort();
    const removedBefore = (await store.listWithRemoved(handover)).removed.length;
    let checks = 0;
    // Passes the check after the new file is written, then reports a cancel.
    const signal = {
      get aborted() {
        return checks > 0;
      },
      throwIfAborted() {
        if (checks++ > 0) throw new Error("canceled");
      },
    };
    const canceled = await rejection(store.storeArtifact({ storeKey: handover, title: "Plan", content: "c", replaceId: original.id, agent, workspace, signal: signal as never }));
    ok(canceled && /canceled/.test(canceled.message) && checks === 2, "a cancel after the old version was copied rejects");
    eq(readdirSync(path.join(store.STORE_ROOT, handover, "files")).sort(), filesBefore, "and leaves no staging folder");
    eq(readFileSync(store.artifactFilePath(handover, await store.getArtifact(handover, original.id)), "utf8"), textBefore, "the live file is unchanged");
    eq((await store.listWithRemoved(handover)).removed.length, removedBefore, "nothing new under removed");
  }

  // replaceIfUnchanged: replace only the version the caller saw, else save a new artifact.
  const seen = await store.saveArtifact({ storeKey: handover, title: "Reply", content: "r1", agent, workspace });
  advance(1000);
  const newer = await store.saveArtifact({ storeKey: handover, title: "Reply", content: "r2", replaceId: seen.id, agent: reviewer, workspace });
  const stale = await store.storeArtifact({ storeKey: handover, title: "Reply", content: "r3", replaceId: seen.id, replaceIfUnchanged: seen, agent, workspace });
  ok(stale.record.id !== seen.id && stale.kept === null, "a stale replace saves a new artifact");
  eq(readFileSync(store.artifactFilePath(handover, await store.getArtifact(handover, seen.id)), "utf8"), "r2", "and leaves the newer version live");
  const fresh = await store.storeArtifact({ storeKey: handover, title: "Reply", content: "r4", replaceId: seen.id, replaceIfUnchanged: newer, agent: reviewer, workspace });
  eq(fresh.record.id, seen.id, "a replace of the version the caller saw goes ahead");

  // A failed index write puts the old folder back and leaves no extra folder behind.
  if (process.getuid?.() !== 0) {
    const live = await store.getArtifact(handover, original.id);
    const before = readdirSync(path.join(store.STORE_ROOT, handover, "files")).sort();
    const removedBefore = (await store.listWithRemoved(handover)).removed.length;
    const storeDirPath = path.join(store.STORE_ROOT, handover);
    chmodSync(storeDirPath, 0o555);
    let failed: Error | null;
    try {
      failed = await rejection(store.storeArtifact({ storeKey: handover, title: "Plan", content: "v5", replaceId: original.id, agent, workspace }));
    } finally {
      chmodSync(storeDirPath, 0o755);
    }
    ok(failed, "the replace fails when index.json can't be written");
    eq(readdirSync(path.join(store.STORE_ROOT, handover, "files")).sort(), before, "no kept or temp folder left behind");
    eq(readFileSync(store.artifactFilePath(handover, live), "utf8"), "v3", "the live file is the version before the failed replace");
    eq((await store.listWithRemoved(handover)).removed.length, removedBefore, "nothing new under removed");
  }
}

// --- A crash in the middle of a replace leaves the old version in a .old folder. The first
// call on the store after a restart puts it back.
{
  const source = slugFor("remote:example.com/crash-source");
  const crashed = slugFor("remote:example.com/crashed");
  const record = await store.saveArtifact({ storeKey: source, title: "Plan", content: "old", agent, workspace });
  const target = path.join(store.STORE_ROOT, crashed);
  mkdirSync(path.join(target, "files", `${record.id}.old-abcd1234`), { recursive: true });
  writeFileSync(path.join(target, "files", `${record.id}.old-abcd1234`, record.filename), "old");
  mkdirSync(path.join(target, "files", "art_keptstaging1.staging-abcd1234"), { recursive: true });
  writeFileSync(path.join(target, "index.json"), JSON.stringify({ version: 1, artifacts: [record] }));
  const back = await store.getArtifact(crashed, record.id);
  eq(readFileSync(store.artifactFilePath(crashed, back), "utf8"), "old", "the .old backup is put back as the live folder");
  eq(readdirSync(path.join(target, "files")), [record.id], "and the staging folder is swept");
}

// --- Invalid store keys never reach the disk.
for (const bad of ["..", ".", "a/b", "null/../x", ""]) {
  ok(await rejection(store.saveArtifact({ storeKey: bad, title: "x", content: "x", agent, workspace })), `saveArtifact refuses store key ${JSON.stringify(bad)}`);
}

// --- Remove, restore, expire.
const temp = await store.saveArtifact({ storeKey: shop, title: "Scratch notes", content: "temp", agent, workspace });
const before = changes.length;
const removal = { agentId: "agent-1", agentTitle: "Main", provider: "claude", workspaceName: "main", reason: "temporary notes" };
const result = await store.removeArtifacts(shop, [temp.id, "art_missing12345"], removal);
eq([result.removed.map((record: { id: string }) => record.id), result.missing], [[temp.id], ["art_missing12345"]], "remove reports removed and missing");
ok(changes.length > before && changes.at(-1) === shop, "remove emits a change");
eq((await store.listArtifacts(shop)).some((record: { id: string }) => record.id === temp.id), false, "removed artifact leaves the list");
ok(existsSync(store.artifactFilePath(shop, temp)), "its file stays until it expires");
const err = await rejection(store.getArtifact(shop, temp.id));
ok(err && /was removed/.test(err.message) && /restore/.test(err.message), "reading a removed artifact explains where it went");
let both = await store.listWithRemoved(shop);
eq([both.removed.length, both.removed[0].removal.reason, both.removed[0].removal.agentTitle], [1, "temporary notes", "Main"], "listWithRemoved shows it");
eq(indexOf(shop).removed.length, 1, "removed list written to index.json");
const nothing = await store.removeArtifacts(shop, ["art_missing12345"], removal);
eq(nothing.removed.length, 0, "removing only missing ids removes nothing");

eq(await store.restoreArtifact(shop, temp.id), "restored", "restore");
both = await store.listWithRemoved(shop);
ok(both.artifacts.some((record: { id: string }) => record.id === temp.id) && both.removed.length === 0, "restored artifact is back");
eq(await store.restoreArtifact(shop, temp.id), "gone", "restoring twice does nothing");
ok(await rejection(store.saveArtifact({ storeKey: shop, title: "x", content: "x", replaceId: "art_missing12345", agent, workspace })), "replace of an unknown id fails");

// Replacing a removed artifact is refused with a hint, and the removed copy stays restorable.
await store.removeArtifacts(shop, [temp.id], removal);
const replaceRemoved = await rejection(store.saveArtifact({ storeKey: shop, title: "x", content: "x", replaceId: temp.id, agent, workspace }));
ok(replaceRemoved && /was removed/.test(replaceRemoved.message), "replace of a removed id explains why it fails");
eq((await store.listWithRemoved(shop)).removed.map((record: { id: string }) => record.id), [temp.id], "removed copy untouched by the failed replace");

// Canceled removal changes nothing: canceled before the call, and canceled while it waits for the lock.
{
  const kept = await store.saveArtifact({ storeKey: shop, title: "Keep me", content: "keep", agent, workspace });
  const aborted = new AbortController();
  aborted.abort();
  ok(await rejection(store.removeArtifacts(shop, [kept.id], removal, { signal: aborted.signal })), "aborted removal rejects");
  const waiting = new AbortController();
  const pending = store.removeArtifacts(shop, [kept.id], removal, { signal: waiting.signal });
  waiting.abort();
  ok(await rejection(pending), "removal canceled while waiting rejects");
  ok((await store.listArtifacts(shop)).some((record: { id: string }) => record.id === kept.id), "canceled removal left the artifact listed");
  await store.deleteArtifact(shop, kept.id);
}

// Expiry: kept until 30 days are up, purged right after, and restore can't bring back an expired one.
const DAY = 24 * 60 * 60 * 1000;
advance(30 * DAY - 1000);
eq((await store.listWithRemoved(shop)).removed.length, 1, "kept until the 30 days are up");
// One millisecond past the 30 days even when the removal and this call share a millisecond.
advance(1001);
eq(await store.restoreArtifact(shop, temp.id), "gone", "restore after expiry fails");
eq((await store.listWithRemoved(shop)).removed.length, 0, "purged after 30 days");
ok(!existsSync(path.dirname(store.artifactFilePath(shop, temp))), "purge deletes the folder");

// --- Removed entries the store can't trust are kept, and their folders are never deleted.
{
  const odd = slugFor("remote:example.com/odd");
  const oddDir = path.join(store.STORE_ROOT, odd);
  const base = { description: null, kind: "markdown", mime: "text/markdown", size: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", agentId: null, agentTitle: null, provider: null, workspaceId: null, workspaceName: null, sourcePath: null, origin: "tool" };
  const removalOf = (at: string) => ({ at, agentId: null, agentTitle: null, provider: null, workspaceName: null, reason: null });
  for (const id of ["art_badtime00001", "art_livetwin0001", "art_ancient00001"]) {
    mkdirSync(path.join(oddDir, "files", id), { recursive: true });
    writeFileSync(path.join(oddDir, "files", id, "a.md"), "a");
  }
  writeFileSync(
    path.join(oddDir, "index.json"),
    JSON.stringify({
      version: 1,
      artifacts: [{ ...base, id: "art_livetwin0001", title: "Live", filename: "a.md" }],
      removed: [
        { ...base, id: "art_badtime00001", title: "Bad time", filename: "a.md", removal: removalOf("not a date") },
        { ...base, id: "art_livetwin0001", title: "Old twin", filename: "a.md", removal: removalOf("2020-01-01T00:00:00.000Z") },
        { ...base, id: "art_ancient00001", title: "Ancient", filename: "a.md", removal: removalOf("2020-01-01T00:00:00.000Z") },
      ],
    }),
  );
  const loaded = await store.listWithRemoved(odd);
  eq(loaded.removed.map((record: { id: string }) => record.id), [], "malformed and expired entries aren't listed as restorable");
  ok(existsSync(path.join(oddDir, "files", "art_badtime00001")), "malformed removal time: folder kept");
  ok(existsSync(path.join(oddDir, "files", "art_livetwin0001", "a.md")), "expired twin of a live artifact: live folder kept");
  ok(!existsSync(path.join(oddDir, "files", "art_ancient00001")), "plain expired entry purged");
  eq(indexOf(odd).removed.map((entry: { id: string }) => entry.id), ["art_badtime00001"], "malformed entry written back as is");
  eq(await store.restoreArtifact(odd, "art_livetwin0001"), "gone", "expired twin can't be restored");

  // Restore when the file is gone, or when the id is live again.
  const fresh = await store.saveArtifact({ storeKey: odd, title: "Fresh", content: "f", agent, workspace });
  await store.removeArtifacts(odd, [fresh.id], removal);
  rmSync(path.dirname(store.artifactFilePath(odd, fresh)), { recursive: true });
  eq(await store.restoreArtifact(odd, fresh.id), "file-missing", "restore without a file");
  eq((await store.listWithRemoved(odd)).removed.length, 0, "entry without a file is dropped");
  const twin = await store.saveArtifact({ storeKey: odd, title: "Twin", content: "t", agent, workspace });
  await store.removeArtifacts(odd, [twin.id], removal);
  const doc = indexOf(odd);
  doc.artifacts.push(doc.removed.find((entry: { id: string }) => entry.id === twin.id));
  writeFileSync(path.join(oddDir, "index.json"), JSON.stringify(doc));
  eq(await store.restoreArtifact(odd, twin.id), "already-live", "restore when the id is listed again");
  ok(existsSync(store.artifactFilePath(odd, twin)), "live file untouched");
}

// --- A folder that can't be deleted keeps its entry, and the next purge tries again.
if (process.getuid?.() !== 0) {
  const stuck = slugFor("remote:example.com/stuck");
  const record = await store.saveArtifact({ storeKey: stuck, title: "Stuck", content: "s", agent, workspace });
  await store.removeArtifacts(stuck, [record.id], removal);
  advance(31 * 24 * 60 * 60 * 1000);
  const files = path.join(store.STORE_ROOT, stuck, "files");
  chmodSync(files, 0o555);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    eq((await store.listWithRemoved(stuck)).removed.length, 0, "an expired entry isn't listed while its delete fails");
    eq(await store.restoreArtifact(stuck, record.id), "gone", "and can't be restored");
    eq(indexOf(stuck).removed?.length, 1, "failed delete keeps the entry");
    ok(existsSync(store.artifactFilePath(stuck, record)), "and the folder");
  } finally {
    console.error = originalError;
    chmodSync(files, 0o755);
  }
  await store.listWithRemoved(stuck);
  eq([indexOf(stuck).removed, existsSync(path.dirname(store.artifactFilePath(stuck, record)))], [undefined, false], "next purge finishes the job");
}

// --- An index written by an older version (no removed list) still loads.
{
  const legacy = slugFor("remote:example.com/legacy");
  const legacyDir = path.join(store.STORE_ROOT, legacy);
  mkdirSync(path.join(legacyDir, "files", "art_legacy000001"), { recursive: true });
  writeFileSync(path.join(legacyDir, "files", "art_legacy000001", "old.md"), "old");
  writeFileSync(
    path.join(legacyDir, "index.json"),
    JSON.stringify({
      version: 1,
      artifacts: [
        { id: "art_legacy000001", title: "Old", description: null, filename: "old.md", kind: "markdown", mime: "text/markdown", size: 3, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", agentId: null, agentTitle: null, provider: null, sourcePath: null },
        { id: "art_future000001", title: "From a newer version", someNewField: true },
      ],
    }),
  );
  const loaded = await store.listWithRemoved(legacy);
  eq([loaded.artifacts.length, loaded.removed.length], [1, 0], "older index loads");
  await store.removeArtifacts(legacy, ["art_legacy000001"], removal);
  const written = indexOf(legacy);
  eq(written.artifacts.map((entry: { id: string }) => entry.id), ["art_future000001"], "unknown entries kept on write");
}

// --- Project key migration: a key change moves the store; an existing target is merged.
const follow = async (projectId: string, slug: string, seq?: number) => (await store.followProjectSlug(projectId, slug, { keySeq: seq })).slug;
{
  eq(await follow("p-shop", shop), shop, "first mapping");
  eq(projectsJson(store.STORE_ROOT)["p-shop"], shop, "projects.json records it");
  await store.removeArtifacts(shop, [copied.id], removal);
  const renamed = slugFor("remote:github.com/acme/shop-renamed");
  eq(await follow("p-shop", renamed), renamed, "key change returns the new slug");
  ok(!existsSync(path.join(store.STORE_ROOT, shop)) && existsSync(path.join(store.STORE_ROOT, renamed)), "store folder renamed");
  const moved = await store.listWithRemoved(renamed);
  eq([moved.artifacts.length, moved.removed.length], [1, 1], "live and removed artifacts moved");

  // Merge: the target store already has artifacts.
  const stale = await store.followProjectSlug("p-other", other);
  await store.saveArtifact({ storeKey: other, title: "Other", content: "other", agent, workspace, owner: stale.owner });
  await follow("p-other", renamed);
  const merged = await store.listWithRemoved(renamed);
  eq([merged.artifacts.length, merged.removed.length], [2, 1], "merge keeps every live and removed record");
  ok(!existsSync(path.join(store.STORE_ROOT, other)), "merged source removed");
  for (const record of [...merged.artifacts, ...merged.removed]) {
    ok(existsSync(store.artifactFilePath(renamed, record)), `file of ${record.id} is in the merged store`);
  }
  eq(await store.knownProjectSlug("p-other"), renamed, "knownProjectSlug reads the mapping");

  // A write that looked up the old slug before the move fails instead of recreating the old store.
  const late = await rejection(store.saveArtifact({ storeKey: other, title: "Late", content: "late", agent, workspace, owner: stale.owner }));
  ok(late instanceof store.StoreMovedError && /Try again/.test(late.message), "save with a ticket from before the move asks to retry");
  ok(await rejection(store.removeArtifacts(other, [merged.artifacts[0].id], removal, { owner: stale.owner })), "removal with an old ticket fails");
  ok(await rejection(store.listWithRemoved(other, stale.owner)), "listing with an old ticket fails");
  ok(!existsSync(path.join(store.STORE_ROOT, other)), "old store not recreated");
  const current = await store.followProjectSlug("p-other", renamed);
  eq((await store.listWithRemoved(renamed, current.owner)).artifacts.length, 2, "a fresh ticket works");

  // Another project that now owns the vacated slug can use it right away.
  const reuse = await store.followProjectSlug("p-newcomer", other);
  const fresh = await store.saveArtifact({ storeKey: other, title: "Newcomer", content: "n", agent, workspace, owner: reuse.owner });
  ok(existsSync(store.artifactFilePath(other, fresh)), "vacated slug reused by another project");
  await store.removeArtifacts(other, [fresh.id], removal, { owner: reuse.owner });
  for (const [name, call] of [
    ["delete", () => store.deleteArtifact(other, fresh.id, stale.owner)],
    ["restore", () => store.restoreArtifact(other, fresh.id, stale.owner)],
    ["read", () => store.getArtifact(other, fresh.id, stale.owner)],
    ["list", () => store.listArtifacts(other, stale.owner)],
  ] as const) {
    ok((await rejection(call())) instanceof store.StoreMovedError, `the old owner's ticket is refused for ${name} in the reused slug`);
  }
  eq(await store.restoreArtifact(other, fresh.id, reuse.owner), "restored", "the newcomer's artifact is untouched");
  await store.deleteArtifact(other, fresh.id, reuse.owner);
}

// --- Keys from older project-list answers never move a store back; newer ones do, at any time.
{
  const a = slugFor("remote:example.com/flip-a");
  const b = slugFor("remote:example.com/flip-b");
  await store.saveArtifact({ storeKey: a, title: "Flip", content: "flip", agent, workspace });
  eq(await follow("p-flip", a, 1), a, "mapped by answer 1");
  eq(await follow("p-flip", b, 3), b, "answer 3 moves it");
  eq(await follow("p-flip", a, 2), b, "a stale answer 2 doesn't move it back");
  ok(!existsSync(path.join(store.STORE_ROOT, a)) && existsSync(path.join(store.STORE_ROOT, b)), "store stayed put");
  eq(await follow("p-flip", a, 4), a, "a newer answer 4 moves it back right away");
  ok(existsSync(path.join(store.STORE_ROOT, a)) && !existsSync(path.join(store.STORE_ROOT, b)), "store moved back");
}

// --- A merge that can't finish reports it, keeps the old mapping, and runs again later.
if (process.getuid?.() !== 0) {
  const from = slugFor("remote:example.com/fail-from");
  const to = slugFor("remote:example.com/fail-to");
  const one = await store.saveArtifact({ storeKey: from, title: "One", content: "1", agent, workspace });
  await store.saveArtifact({ storeKey: to, title: "Target", content: "t", agent, workspace });
  const before = await store.followProjectSlug("p-fail", from);
  const targetFiles = path.join(store.STORE_ROOT, to, "files");
  chmodSync(targetFiles, 0o555);
  const originalError = console.error;
  console.error = () => undefined;
  const failed = await rejection(store.followProjectSlug("p-fail", to));
  console.error = originalError;
  chmodSync(targetFiles, 0o755);
  ok(failed instanceof store.StoreMoveFailedError && /try again/i.test(failed.message), "failed move is reported");
  const { lookupFailureMessage } = await import(root + "/server/project.ts");
  eq(lookupFailureMessage(failed), failed!.message, "tools and panel show the move error as is");
  eq(projectsJson(store.STORE_ROOT)["p-fail"], from, "mapping unchanged");
  ok(await rejection(store.saveArtifact({ storeKey: from, title: "x", content: "x", agent, workspace, owner: before.owner })), "old tickets stop working once a move started");
  eq(await follow("p-fail", to), to, "the retry finishes the merge");
  ok(existsSync(store.artifactFilePath(to, one)) && !existsSync(path.join(store.STORE_ROOT, from)), "everything moved on retry");
}

// --- Merge with entries this version can't read, ids shared inside the source, and an id both stores have.
{
  const base = { description: null, kind: "markdown", mime: "text/markdown", size: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", agentId: null, agentTitle: null, provider: null, workspaceId: null, workspaceName: null, sourcePath: null, origin: "tool" };
  const removalAt = (at: string) => ({ at, agentId: null, agentTitle: null, provider: null, workspaceName: null, reason: "x" });
  const now = new Date(Date.now()).toISOString();
  const write = (slug: string, doc: unknown, ids: string[]) => {
    for (const id of ids) {
      mkdirSync(path.join(store.STORE_ROOT, slug, "files", id), { recursive: true });
      writeFileSync(path.join(store.STORE_ROOT, slug, "files", id, "a.md"), `${slug}:${id}`);
    }
    writeFileSync(path.join(store.STORE_ROOT, slug, "index.json"), JSON.stringify(doc));
  };
  const from = slugFor("remote:example.com/merge-from");
  const to = slugFor("remote:example.com/merge-to");
  write(from, {
    version: 1,
    artifacts: [{ ...base, id: "art_mergelive001", title: "Live", filename: "a.md" }, { id: "art_mergenew0001", title: "Newer format", extra: 1 }, { ...base, id: "art_collision001", title: "Clash", filename: "a.md" }, { title: "No id at all" }],
    removed: [
      { ...base, id: "art_mergegone001", title: "Removed", filename: "a.md", removal: removalAt(now) },
      { id: "art_mergeodd0001", odd: true },
      // Expired, and an unreadable entry with the same id: the folder must survive the merge and the next purge.
      { ...base, id: "art_twinunkn0001", title: "Expired", filename: "a.md", removal: removalAt("2020-01-01T00:00:00.000Z") },
      { id: "art_twinunkn0001", odd: true },
      // Expired first, then a twin that is still restorable.
      { ...base, id: "art_twinkeep0001", title: "Expired twin", filename: "a.md", removal: removalAt("2020-01-01T00:00:00.000Z") },
      { ...base, id: "art_twinkeep0001", title: "Restorable twin", filename: "a.md", removal: removalAt(now) },
    ],
  }, ["art_mergelive001", "art_mergenew0001", "art_collision001", "art_mergegone001", "art_mergeodd0001", "art_twinunkn0001", "art_twinkeep0001"]);
  write(to, { version: 1, artifacts: [{ ...base, id: "art_collision001", title: "Clash in target", filename: "a.md" }] }, ["art_collision001"]);
  await follow("p-merge", from);
  const originalError = console.error;
  console.error = () => undefined;
  await follow("p-merge", to);
  console.error = originalError;
  const target = indexOf(to);
  eq(target.artifacts.map((entry: { id?: string; title: string }) => entry.id ?? entry.title).sort(), ["No id at all", "art_collision001", "art_mergelive001", "art_mergenew0001"], "live and unreadable entries merged");
  eq(
    target.removed.map((entry: { id: string }) => entry.id).sort(),
    ["art_mergegone001", "art_mergeodd0001", "art_twinkeep0001", "art_twinkeep0001", "art_twinunkn0001", "art_twinunkn0001"],
    "removed entries merged together with their twins",
  );
  for (const id of ["art_mergelive001", "art_mergenew0001", "art_mergegone001", "art_mergeodd0001", "art_twinunkn0001", "art_twinkeep0001"]) {
    ok(existsSync(path.join(store.STORE_ROOT, to, "files", id, "a.md")), `folder of ${id} moved`);
  }
  eq(readFileSync(path.join(store.STORE_ROOT, to, "files", "art_collision001", "a.md"), "utf8"), `${to}:art_collision001`, "target's own file not overwritten");
  eq(readFileSync(path.join(store.STORE_ROOT, from, "files", "art_collision001", "a.md"), "utf8"), `${from}:art_collision001`, "clashing file stays in the old store");
  eq(indexOf(from).artifacts.map((entry: { id: string }) => entry.id), ["art_collision001"], "old store's index lists only what stayed");

  const after = await store.listWithRemoved(to);
  eq(after.removed.map((record: { id: string; title: string }) => record.title).sort(), ["Removed", "Restorable twin"], "purge in the target drops only the expired entries");
  ok(existsSync(path.join(store.STORE_ROOT, to, "files", "art_twinunkn0001", "a.md")), "folder shared with an unreadable entry survives the purge");
  ok(existsSync(path.join(store.STORE_ROOT, to, "files", "art_twinkeep0001", "a.md")), "folder of a restorable twin survives the purge");
  eq(await store.restoreArtifact(to, "art_twinkeep0001"), "restored", "the restorable twin restores");
}

// --- A merge that stopped halfway runs again without leaving stale copies in the old store.
{
  const base = { description: null, kind: "markdown", mime: "text/markdown", size: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", agentId: null, agentTitle: null, provider: null, workspaceId: null, workspaceName: null, sourcePath: null, origin: "tool" };
  const from = slugFor("remote:example.com/half-from");
  const to = slugFor("remote:example.com/half-to");
  const entry = (id: string) => ({ ...base, id, title: id, filename: "a.md" });
  // The first run moved art_halfdone0001 and wrote the target's index, then stopped before the
  // old store was cleaned up. art_halfnext0001 is still in the old store.
  mkdirSync(path.join(store.STORE_ROOT, to, "files", "art_halfdone0001"), { recursive: true });
  writeFileSync(path.join(store.STORE_ROOT, to, "files", "art_halfdone0001", "a.md"), "done");
  mkdirSync(path.join(store.STORE_ROOT, to, "files", "art_halftarget01"), { recursive: true });
  writeFileSync(path.join(store.STORE_ROOT, to, "files", "art_halftarget01", "a.md"), "target");
  writeFileSync(path.join(store.STORE_ROOT, to, "index.json"), JSON.stringify({ version: 1, artifacts: [entry("art_halftarget01"), entry("art_halfdone0001"), { title: "No id" }] }));
  mkdirSync(path.join(store.STORE_ROOT, from, "files", "art_halfnext0001"), { recursive: true });
  writeFileSync(path.join(store.STORE_ROOT, from, "files", "art_halfnext0001", "a.md"), "next");
  writeFileSync(path.join(store.STORE_ROOT, from, "index.json"), JSON.stringify({ version: 1, artifacts: [entry("art_halfdone0001"), entry("art_halfnext0001"), { title: "No id" }] }));
  await follow("p-half", from);
  await follow("p-half", to);
  eq(indexOf(to).artifacts.map((record: { id?: string; title: string }) => record.id ?? record.title).sort(), ["No id", "art_halfdone0001", "art_halfnext0001", "art_halftarget01"], "each entry listed once in the target");
  ok(!existsSync(path.join(store.STORE_ROOT, from)), "old store cleaned up, no stale copy left for search");
}

// --- A store shared by two project ids is never moved away from the other.
{
  const shared = slugFor("remote:example.com/shared");
  await store.saveArtifact({ storeKey: shared, title: "Shared", content: "s", agent, workspace });
  await follow("p-clone-1", shared);
  await follow("p-clone-2", shared);
  await follow("p-clone-1", slugFor("remote:example.com/shared-moved"));
  ok(existsSync(path.join(store.STORE_ROOT, shared)), "shared store stays for the other clone");
}

// --- Only expected folders exist.
ok(storeFolders(store.STORE_ROOT).every((name) => /-[0-9a-f]{10}$/.test(name)), "every store folder is a slug");
ok(!storeFolders(store.STORE_ROOT).some((name) => /null|undefined/.test(name)), "no null or undefined folders");

// --- Leaving a shared store: a call the project already started finishes first, later ones are refused.
{
  const sharedSlug = slugFor("remote:example.com/shared-detach");
  const nextSlug = slugFor("remote:example.com/shared-detach-next");
  const a = await store.followProjectSlug("p-detach-a", sharedSlug);
  const b = await store.followProjectSlug("p-detach-b", sharedSlug);
  const theirs = await store.saveArtifact({ storeKey: sharedSlug, title: "B's", content: "b", agent, workspace, owner: b.owner });
  const big = path.join(home, "big.bin");
  writeFileSync(big, Buffer.alloc(40 * 1024 * 1024, 1));
  const finished: string[] = [];
  const saving = store
    .saveArtifact({ storeKey: sharedSlug, title: "Big", sourcePath: big, agent, workspace, owner: a.owner })
    .then(
      () => finished.push("save"),
      (error: Error) => finished.push(error instanceof store.StoreMovedError ? "save refused" : `save failed: ${error.message}`),
    );
  // Start leaving once the save holds the lock and is copying.
  const files = path.join(store.STORE_ROOT, sharedSlug, "files");
  const staging = () => existsSync(files) && readdirSync(files).some((name) => name.includes(".staging-"));
  for (let i = 0; i < 5000 && !staging(); i++) await new Promise((resolve) => setImmediate(resolve));
  ok(staging(), "the save is copying when the project starts leaving");
  const leaving = store.followProjectSlug("p-detach-a", nextSlug).then(() => finished.push("detach"));
  await Promise.all([saving, leaving]);
  ok(finished[0] === "save refused" || (finished[0] === "save" && finished[1] === "detach"), `a started save finishes before the project leaves (${finished.join(", ")})`);
  const late = await rejection(store.removeArtifacts(sharedSlug, [theirs.id], removal, { owner: a.owner }));
  ok(late instanceof store.StoreMovedError, "removal with the old ticket is refused after leaving");
  eq((await store.listArtifacts(sharedSlug, b.owner)).some((record: { id: string }) => record.id === theirs.id), true, "the other project's artifact is untouched");
  rmSync(big);
}

// --- projects.json can't be written after a move: memory follows the store, and nothing else changes
// until projects.json is written. Then a second move can't reuse the first one's old slug.
{
  const x = slugFor("remote:example.com/persist-x");
  const y = slugFor("remote:example.com/persist-y");
  const z = slugFor("remote:example.com/persist-z");
  const a0 = await store.followProjectSlug("p-persist-a", x);
  const artA = await store.saveArtifact({ storeKey: x, title: "A", content: "a", agent, workspace, owner: a0.owner });
  const b0 = await store.followProjectSlug("p-persist-b", z);
  const artB = await store.saveArtifact({ storeKey: z, title: "B", content: "b", agent, workspace, owner: b0.owner });
  const file = path.join(store.STORE_ROOT, "projects.json");
  renameSync(file, `${file}.bak`);
  mkdirSync(path.join(file, "blocker"), { recursive: true });
  const originalError = console.error;
  console.error = () => undefined;
  const failed = await rejection(store.followProjectSlug("p-persist-a", y));
  const blockedB = await rejection(store.followProjectSlug("p-persist-b", x));
  const blockedOther = await rejection(store.followProjectSlug("p-shop-like", slugFor("remote:example.com/persist-other")));
  console.error = originalError;
  ok(failed instanceof store.StoreMoveFailedError && /projects\.json/.test(failed.message), "failed mapping write is reported");
  ok(existsSync(store.artifactFilePath(y, artA)), "the move itself happened");
  eq(await store.knownProjectSlug("p-persist-a"), y, "memory follows the store");
  ok(blockedB instanceof store.StoreMoveFailedError && blockedOther instanceof store.StoreMoveFailedError, "no other mapping change while projects.json is behind");
  ok(existsSync(store.artifactFilePath(z, artB)) && !existsSync(path.join(store.STORE_ROOT, x)), "the second move didn't run");
  ok(!readdirSync(store.STORE_ROOT).some((name) => name.endsWith(".tmp")), "no temp file left behind");
  ok((await rejection(store.saveArtifact({ storeKey: x, title: "x", content: "x", agent, workspace, owner: a0.owner }))) instanceof store.StoreMovedError, "the old ticket is refused");
  rmSync(file, { recursive: true });
  renameSync(`${file}.bak`, file);
  const b1 = await store.followProjectSlug("p-persist-b", x);
  eq(projectsJson(store.STORE_ROOT)["p-persist-a"], y, "the next call writes the pending mapping first");
  eq((await store.listArtifacts(x, b1.owner)).map((record: { id: string }) => record.id), [artB.id], "B's store moved into the free slug, alone");
  const a1 = await store.followProjectSlug("p-persist-a", y);
  eq((await store.listArtifacts(y, a1.owner)).map((record: { id: string }) => record.id), [artA.id], "A keeps only its own artifacts");
  const restarted = await import(root + "/server/store.ts?restart");
  eq([await restarted.knownProjectSlug("p-persist-a"), await restarted.knownProjectSlug("p-persist-b")], [y, x], "after a restart both mappings hold");
}

// --- A restart while projects.json is one move behind: the next lookup only records where the store is.
{
  const from = slugFor("remote:example.com/restart-from");
  const to = slugFor("remote:example.com/restart-to");
  const t0 = await store.followProjectSlug("p-restart", from);
  const art = await store.saveArtifact({ storeKey: from, title: "R", content: "r", agent, workspace, owner: t0.owner });
  const file = path.join(store.STORE_ROOT, "projects.json");
  renameSync(file, `${file}.bak`);
  mkdirSync(path.join(file, "blocker"), { recursive: true });
  const originalError = console.error;
  console.error = () => undefined;
  await rejection(store.followProjectSlug("p-restart", to));
  console.error = originalError;
  rmSync(file, { recursive: true });
  renameSync(`${file}.bak`, file);
  // A new process reads the old mapping, while the store already sits under the new slug.
  const fresh = await import(root + "/server/store.ts?restart-behind");
  eq(await fresh.knownProjectSlug("p-restart"), from, "projects.json still has the old slug");
  const t1 = await fresh.followProjectSlug("p-restart", to);
  eq((await fresh.listArtifacts(to, t1.owner)).map((record: { id: string }) => record.id), [art.id], "the store is found under the new slug");
  eq(projectsJson(store.STORE_ROOT)["p-restart"], to, "and recorded");
}

// --- First reads of projects.json from search and from a lookup at once share one load.
{
  const cold = await import(root + "/server/store.ts?cold");
  const before = Object.keys(projectsJson(store.STORE_ROOT)).length;
  const coldSlug = slugFor("remote:example.com/cold");
  const [, coldTicket] = await Promise.all([cold.knownProjectSlugs(), cold.followProjectSlug("p-cold", coldSlug), cold.knownProjectSlug("p-shop")]);
  const saved = await rejection(cold.saveArtifact({ storeKey: coldSlug, title: "Cold", content: "c", agent, workspace, owner: coldTicket.owner }));
  eq(saved, null, "a fresh ticket works after concurrent first reads");
  eq((await cold.knownProjectSlugs()).get("p-cold"), coldSlug, "the mapping in memory is the updated one");
  const second = await cold.followProjectSlug("p-cold-2", slugFor("remote:example.com/cold-2"));
  eq(Object.keys(projectsJson(store.STORE_ROOT)).length, before + 2, "later writes keep every mapping");
  ok(second.slug, "second mapping");
}

done("store");
