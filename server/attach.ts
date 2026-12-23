import { pathToFileURL } from "node:url";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginAttachmentItem, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ArtifactRecord } from "../shared/artifacts";
import { ATTACH_RESOURCE_TYPE, type searchArtifactsRpc } from "../shared/attach";
import { hostReportsKeys, slugFor, storageKeyFor, withTimeout } from "./project";
import { ATTACH_TEXT_MAX_BYTES, type SnapshotContent, attachmentText, cutUtf8 } from "./snapshot";
import { artifactFilePath, knownProjectSlugs, listStoreKeys, peekArtifacts, readPrefix } from "./store";

const MAX_RESULTS = 30;
/** An empty query lists the newest artifacts. Fewer, since the user hasn't narrowed anything yet. */
const MAX_RESULTS_EMPTY_QUERY = 15;
/** Content carried by one search response. Items after that get the header and the path only. */
const RESPONSE_TEXT_BUDGET_BYTES = 120 * 1024;
const NAMES_TTL_MS = 30_000;
const NAMES_TIMEOUT_MS = 2_000;
const CONTENT_CACHE_SIZE = 200;

let projectNames: { at: number; names: Map<string, string> } | null = null;
/** Search runs on every keystroke, so each problem is logged once. */
const logged = new Set<string>();
/** Recent file contents, so typing in the picker doesn't read the same files again. */
const contentCache = new Map<string, { text: string; truncated: boolean; bytes: number }>();

function logOnce(message: string): void {
  if (logged.has(message)) return;
  if (logged.size > 200) logged.clear();
  logged.add(message);
  console.error(`[artifacts] ${message}`);
}

/** "github.com_me_repo-0123456789" -> "github.com/me/repo": the readable part of a slug from slugFor. */
export function readableSlug(slug: string): string {
  return slug.replace(/-[0-9a-f]{10}$/, "").replace(/_/g, "/") || slug;
}

/** Maps store slugs to project names. Cached for a short time so typing in the picker stays fast. */
async function slugNames(paseo: PaseoApi): Promise<Map<string, string>> {
  if (projectNames && Date.now() - projectNames.at < NAMES_TTL_MS) return projectNames.names;
  const names = new Map<string, string>();
  try {
    const [{ projects }, slugs] = await Promise.all([
      withTimeout(paseo.projects.list(), NAMES_TIMEOUT_MS, "project list"),
      knownProjectSlugs(),
    ]);
    // Same key rule as resolveProject: the root folder only counts on hosts without any keys.
    const hostHasKeys = hostReportsKeys(projects);
    for (const project of projects as unknown[]) {
      if (!project || typeof project !== "object") continue;
      const record = project as Record<string, unknown>;
      const name = [record.projectCustomName, record.projectDisplayName].find(
        (value): value is string => typeof value === "string" && value.trim() !== "",
      );
      if (!name) continue;
      const key = storageKeyFor(record, hostHasKeys);
      if (key) names.set(slugFor(key), name);
      const known = typeof record.projectId === "string" ? slugs.get(record.projectId) : undefined;
      if (known) names.set(known, name);
    }
  } catch (error) {
    // Not cached, so the next search tries again.
    logOnce(`project names unavailable for search: ${String(error)}`);
    return names;
  }
  projectNames = { at: Date.now(), names };
  return names;
}

function matches(record: ArtifactRecord, words: string[]): boolean {
  if (words.length === 0) return true;
  const haystack = `${record.title}\n${record.filename}\n${record.description ?? ""}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

interface Hit {
  slug: string;
  record: ArtifactRecord;
}

async function readContent(slug: string, record: ArtifactRecord, path: string) {
  const key = `${slug}:${record.id}:${record.updatedAt}:${record.size}`;
  const cached = contentCache.get(key);
  if (cached) {
    // Move to the end: the Map's order is the eviction order.
    contentCache.delete(key);
    contentCache.set(key, cached);
    return cached;
  }
  const { buffer, truncated } = await readPrefix(path, ATTACH_TEXT_MAX_BYTES + 4);
  const cut = cutUtf8(buffer, ATTACH_TEXT_MAX_BYTES);
  const entry = { text: cut.text, truncated: truncated || cut.truncated, bytes: Buffer.byteLength(cut.text) };
  contentCache.set(key, entry);
  if (contentCache.size > CONTENT_CACHE_SIZE) {
    const oldest = contentCache.keys().next().value;
    if (oldest !== undefined) contentCache.delete(oldest);
  }
  return entry;
}

function toItem(hit: Hit, projectName: string, path: string, content: SnapshotContent): PluginAttachmentItem {
  const { slug, record } = hit;
  const by = record.workspaceName ?? record.agentTitle;
  return {
    id: `${slug}:${record.id}`,
    identifier: record.filename,
    title: record.title,
    subtitle: [projectName, record.kind, by].filter(Boolean).join(" · "),
    url: pathToFileURL(path).href,
    text: attachmentText({ record, projectName, path, content }),
    resourceType: ATTACH_RESOURCE_TYPE,
  };
}

/**
 * Searches the artifacts of every project on this host, newest first. Read only: it never takes a
 * store lock or writes, and a project with a damaged index is skipped.
 */
export async function handleSearch(
  { query }: RpcInput<typeof searchArtifactsRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof searchArtifactsRpc>> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const [slugs, names] = await Promise.all([listStoreKeys(), slugNames(paseo)]);
  const perStore = await Promise.all(
    slugs.map(async (slug): Promise<Hit[]> => {
      try {
        const records = await peekArtifacts(slug);
        return records.filter((record) => matches(record, words)).map((record) => ({ slug, record }));
      } catch (error) {
        logOnce(`skipped store ${slug} in search: ${String(error)}`);
        return [];
      }
    }),
  );
  const hits = perStore
    .flat()
    .sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt))
    .slice(0, words.length === 0 ? MAX_RESULTS_EMPTY_QUERY : MAX_RESULTS);

  const items: PluginAttachmentItem[] = [];
  let budget = RESPONSE_TEXT_BUDGET_BYTES;
  for (const hit of hits) {
    const { slug, record } = hit;
    try {
      const path = artifactFilePath(slug, record);
      let content: SnapshotContent = { state: "omitted" };
      if ((record.kind === "markdown" || record.kind === "text") && budget > 0) {
        try {
          const read = await readContent(slug, record, path);
          if (read.bytes <= budget) {
            budget -= read.bytes;
            content = { state: "text", text: read.text, truncated: read.truncated };
          } else {
            // Keep "first hits get the text": once one doesn't fit, the rest get the path only.
            budget = 0;
          }
        } catch (error) {
          logOnce(`could not read ${slug}/${record.id} for an attachment: ${String(error)}`);
          content = { state: "unreadable" };
        }
      }
      items.push(toItem(hit, names.get(slug) ?? readableSlug(slug), path, content));
    } catch (error) {
      logOnce(`skipped ${slug}/${record.id} in search: ${String(error)}`);
    }
  }
  return { items };
}
