import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type {
  deleteArtifactRpc,
  listArtifactsRpc,
  openArtifactRpc,
  previewArtifactRpc,
  restoreArtifactRpc,
  watchArtifactsSubscription,
} from "../shared/artifacts";
import { CHAT_TEXT_MAX_BYTES, type chatTextRpc } from "../shared/chat";
import {
  artifactFilePath,
  deleteArtifact,
  getArtifact,
  listWithRemoved,
  onAnyStoreChange,
  readPrefix,
  restoreArtifact,
  storeDir,
} from "./store";
import { ProjectUnavailableError, lookupFailureMessage, projectSlugs, resolveProject, type ProjectRef } from "./project";
import { cutUtf8 } from "./snapshot";

const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const LAUNCH_GRACE_MS = 1500;

/**
 * The panel's list. A workspace without a usable project is a normal answer, not an error, so
 * the panel can explain it and doesn't retry. A failed lookup still throws.
 */
export async function handleList(
  { workspaceId }: RpcInput<typeof listArtifactsRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof listArtifactsRpc>> {
  let project;
  try {
    project = await resolveProject(paseo, workspaceId);
  } catch (error) {
    if (error instanceof ProjectUnavailableError) {
      return { status: "unavailable", reason: error.reason, message: error.message };
    }
    throw new Error(lookupFailureMessage(error));
  }
  const { artifacts, removed } = await listWithRemoved(project.slug, project.owner);
  return { status: "ready", projectName: project.name, storeDir: storeDir(project.slug), artifacts, removed };
}

/** The project's store slug, or an error that says why there is none. */
async function projectOf(paseo: PluginHandlerContext["paseo"], workspaceId: string): Promise<ProjectRef> {
  try {
    return await resolveProject(paseo, workspaceId);
  } catch (error) {
    throw new Error(lookupFailureMessage(error));
  }
}

export async function handlePreview(
  { workspaceId, id }: RpcInput<typeof previewArtifactRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof previewArtifactRpc>> {
  const { slug, owner } = await projectOf(paseo, workspaceId);
  const record = await getArtifact(slug, id, owner);
  const file = artifactFilePath(slug, record);
  if (record.kind === "markdown" || record.kind === "text") {
    const { buffer, truncated } = await readPrefix(file, MAX_TEXT_PREVIEW_BYTES);
    return { kind: record.kind, text: buffer.toString("utf8"), truncated };
  }
  if (record.kind === "image") {
    const { size } = await stat(file);
    if (size > MAX_IMAGE_PREVIEW_BYTES) {
      return { kind: "unavailable", reason: "This image is too large to preview here. Use Open." };
    }
    return { kind: "image", mime: record.mime, base64: (await readFile(file)).toString("base64") };
  }
  return { kind: "unavailable", reason: "No preview for this file type." };
}

export async function handleChatText(
  { workspaceId, id, withText }: RpcInput<typeof chatTextRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof chatTextRpc>> {
  const { slug, owner } = await projectOf(paseo, workspaceId);
  const record = await getArtifact(slug, id, owner);
  const file = artifactFilePath(slug, record);
  if (!withText || (record.kind !== "markdown" && record.kind !== "text")) {
    return { path: file, text: null, truncated: false };
  }
  const { buffer, truncated } = await readPrefix(file, CHAT_TEXT_MAX_BYTES + 4);
  const cut = cutUtf8(buffer, CHAT_TEXT_MAX_BYTES);
  return { path: file, text: cut.text, truncated: truncated || cut.truncated };
}

/**
 * Environment for desktop apps started by Open. A daemon that runs inside Electron sets
 * ELECTRON_RUN_AS_NODE, and an AppImage adds its own library and data paths. Neither should
 * leak into the user's apps.
 */
function desktopEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const mount = env.APPDIR;
  if (!mount && !env.APPIMAGE) return env;
  delete env.LD_LIBRARY_PATH;
  delete env.GSETTINGS_SCHEMA_DIR;
  for (const key of ["PATH", "XDG_DATA_DIRS"]) {
    const value = env[key];
    if (!value) continue;
    const parts = value
      .split(path.delimiter)
      .filter((part) => !part.startsWith("/tmp/.mount_") && !(mount && part.startsWith(mount)));
    if (parts.length > 0) env[key] = parts.join(path.delimiter);
    else delete env[key];
  }
  return env;
}

interface Opener {
  command: string;
  args: string[];
  /** Some openers (Windows Explorer) exit non-zero even when they worked. */
  trustExitCode: boolean;
}

/** The system's own way to open a file or show it in its folder. */
function opener(file: string, action: "open" | "reveal"): Opener {
  if (process.platform === "darwin") {
    return { command: "open", args: action === "open" ? [file] : ["-R", file], trustExitCode: true };
  }
  if (process.platform === "win32") {
    return {
      command: "explorer.exe",
      args: action === "open" ? [file] : [`/select,${file}`],
      trustExitCode: false,
    };
  }
  return { command: "xdg-open", args: [action === "open" ? file : path.dirname(file)], trustExitCode: true };
}

/** Starts the opener and fails if it can't start or exits with an error right away. */
function launch({ command, args, trustExitCode }: Opener): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", env: desktopEnv() });
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, LAUNCH_GRACE_MS);
    child.once("error", (error: Error) => {
      clearTimeout(timer);
      reject(new Error(`${command} failed: ${error.message}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 || !trustExitCode) resolve();
      else reject(new Error(`${command} exited with code ${code}. No app is set up to open this file.`));
    });
  });
}

export async function handleOpen(
  { workspaceId, id, action }: RpcInput<typeof openArtifactRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof openArtifactRpc>> {
  const { slug, owner } = await projectOf(paseo, workspaceId);
  const record = await getArtifact(slug, id, owner);
  const file = artifactFilePath(slug, record);
  await stat(file);
  await launch(opener(file, action));
  return { path: file };
}

export async function handleDelete(
  { workspaceId, id }: RpcInput<typeof deleteArtifactRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof deleteArtifactRpc>> {
  const { slug, owner } = await projectOf(paseo, workspaceId);
  return { deleted: await deleteArtifact(slug, id, owner) };
}

export async function handleRestore(
  { workspaceId, id }: RpcInput<typeof restoreArtifactRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof restoreArtifactRpc>> {
  const { slug, owner } = await projectOf(paseo, workspaceId);
  return { status: await restoreArtifact(slug, id, owner) };
}

/**
 * Must not return a promise: a resolved one closes the subscription. The listener is attached
 * right away and each change is matched to this workspace's project when it happens, so a slow
 * lookup can't leave a dead watch, and a project key change doesn't break it. The match only
 * reads, except when the project's key changed and its store hasn't moved yet: then it moves
 * the store right away, like 1.2.0 did on every change, so the old slug doesn't stay claimable.
 */
export function handleWatch(
  { workspaceId }: SubscriptionInput<typeof watchArtifactsSubscription>,
  { paseo, push, signal }: PluginSubscriptionContext<{ type: "changed" }>,
): void {
  const stop = onAnyStoreChange((storeKey) => {
    void projectSlugs(paseo, workspaceId)
      .then(
        async (slugs) => {
          // No project: no store of this workspace's can change.
          if (slugs === null) return false;
          // Two slugs: the key's and the one in projects.json. Move the store now.
          if (slugs.size > 1) {
            await resolveProject(paseo, workspaceId).catch((error: unknown) => {
              console.error(`[artifacts] could not move the store of workspace ${workspaceId}`, error);
            });
            return true;
          }
          return slugs.has(storeKey);
        },
        // Can't tell which project this is right now. A spare refetch is cheap.
        () => true,
      )
      .then((matches) => {
        if (matches && !signal.aborted) return push({ type: "changed" });
        return undefined;
      })
      .catch(() => undefined);
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
}
