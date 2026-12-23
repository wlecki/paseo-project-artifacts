Everything your agents make for you, in one tab. Reports, research notes, charts and spreadsheets stop getting lost in old chats.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

## How it works

Agents save their deliverables here on their own. When one forgets and answers with a document in the chat, the plugin saves that reply too, marked "auto". The list is shared by every workspace of a project, so agents can find and reuse each other's work.

Agents can also clean up: they remove artifacts they only needed for a while, or old copies and duplicates. Removed artifacts go to Recently removed at the bottom of the tab, where you can restore them for 30 days. After that they're deleted. When an agent saves a new version over another agent's artifact, the old version goes there too.

Workspaces without a project (No project in the sidebar) have no artifacts. Agents there don't get the tools, and the tab says why.

## What you can do

- Preview Markdown, text and images. Other files open in their default app.
- Add an artifact to a chat as a short reference or as the full text.
- Select part of an artifact and add just that to a chat (desktop and web).
- Attach any artifact from the composer's attach menu.

## Settings

Under Settings → Plugins → Project artifacts, all on by default: approve the artifact tools without asking, tell agents about artifacts, save finished answers automatically, and let agents remove artifacts. Removal is never approved automatically: it asks you like any other tool, unless the agent runs in a mode that skips permission prompts.

Optional: to try the agent changes in a few places first, create `~/.paseo/plugin-data/project-artifacts/rollout.json` with `workspaceIds` and `cwdPrefixes` (lists of workspace ids and folder prefixes), then reload the plugin. Only matching workspaces get the remove tool and the project check. The others keep save, list and read. Without the file, every workspace gets them.

## Your data

- Files stay on your machine in `~/.paseo/plugin-data/project-artifacts/`, outside your repos. The plugin makes no network requests.
- Every agent in a project can read its artifacts, and what an agent reads goes to its provider, like any tool result.
- The attach picker lists artifacts from all your projects.
- Saved items stay until you delete them in the tab, or an agent removes them and 30 days pass.

Needs Paseo 0.17.4 or newer, with tool injection on. Tested on Linux.
