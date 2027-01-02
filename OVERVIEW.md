Everything your agents make for you, in one tab. Reports, research notes, charts and spreadsheets stop getting lost in old chats.

![Project artifacts with nine files and a Recently removed link](assets/screenshot-explorer.png)

## How it works

Agents save their deliverables here. Every workspace in a project shares the same list, so agents can find and reuse each other's work.

If an agent replies with a standalone document, the plugin can save it and mark it "auto". It skips the reply if it can’t read the full turn, if the agent edited files or if it already saved an artifact.

Agents can also remove temporary files, old copies and duplicates from the list. Removed artifacts go to Recently removed at the bottom of the tab, where you can restore them for 30 days. After that they're deleted. When an agent saves a new version over another agent's artifact, the old version goes there too.

Workspaces without a project (No project in the sidebar) have no artifacts. Agents there don't get the tools, and the tab says why.

## What you can do

- Preview Markdown, text and images. Other files open in their default app.
- Add an artifact to a chat as a short reference or as the full text.
- Select part of an artifact and add just that to a chat (desktop and web).
- Attach any artifact from the composer's attach menu.

## Settings

All four options in Settings → Plugins → Project artifacts are on by default.

- **Approve artifact tools without asking** applies only to save, list and read requests the plugin can verify. Paseo still asks before removal unless your agent skips prompts.
- **Tell agents about artifacts** adds instructions to new chats if the provider accepts them. Agents can still use the tools without those instructions.
- **Save finished answers automatically** saves replies that read like standalone documents.
- **Let agents remove artifacts** gives agents the removal tool when a session opens.

Optional: to try the agent changes in a few places first, create `~/.paseo/plugin-data/project-artifacts/rollout.json` with `workspaceIds` and `cwdPrefixes` (lists of workspace ids and folder prefixes), then reload the plugin. Only matching workspaces get the remove tool and the project check. The others keep save, list and read. Without the file, every workspace gets them.

## Your data

- Files stay on your machine in `~/.paseo/plugin-data/project-artifacts/`, outside your repos. The plugin makes no network requests.
- Every agent in a project can read its artifacts, and what an agent reads goes to its provider, like any tool result.
- The attach picker lists artifacts from all your projects.
- Saved items stay until you delete them in the tab, or an agent removes them and 30 days pass.

Needs Paseo 0.17.4 or newer. To let agents work with artifacts, enable tool injection and use a provider that supports Paseo's plugin tools. Tested on Linux.
