Your agents write reports, research notes, charts and spreadsheets. Project artifacts keeps them in one tab, so you don't have to dig through old chats to find them.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

## How it works

Every agent gets three tools: `artifacts_save`, `artifacts_list` and `artifacts_read`. Agents are told to save what they make for you without being asked, and other agents in the project can find it and build on it. Code and project docs stay in your repo as usual.

Agents don't always save. So when an agent finishes a turn, the plugin also reads its final reply. If the reply looks like a standalone document (a title, section headings, enough text, not a coding or status report), the plugin saves it as Markdown with an "auto" label. The check is strict, so some documents are missed.

An agent that writes its deliverable as a file in your project isn't covered: turns that change files are skipped. Ask that agent to save it, or paste the text from the Copy output instructions button into its prompt.

## What you get

- One list per project, shared by all its workspaces and worktrees. Newest first, with the agent and workspace that made each item.
- Previews for Markdown, text and images. Other files open in their default app or in their folder.
- Copy, delete, and a live refresh when an agent saves something.
- **Add to chat** in an artifact's detail view. "Reference" adds one line with the artifact's id and stored path, so the agent can read it with `artifacts_read`. "Full text" (Markdown and text only) quotes the content, up to 100 KB. The text goes to the focused chat. When no chat is focused, you pick one of the workspace's chats, and with no chats it's copied to the clipboard.
- **Attach project artifact** in the composer's attach menu. The picker lists artifacts from all projects on the host, newest first, and searches titles, file names and descriptions. Auto-saved replies are included, and so are artifacts of projects removed from Paseo, as long as their folder is still there. The attached text is a snapshot taken when the picker lists the artifact: up to 20 KB of text for Markdown and text, and only the stored path for images and other files. To keep the picker fast, only the first matches carry their text (about 120 KB in total), and the rest carry the path only.
- Works with any agent provider that receives Paseo's tools.

## Settings

All three are on by default, under Settings → Plugins → Project artifacts.

- **Approve artifact tools without asking.** Answers permission prompts for the three artifact tools only. Prompts for every other tool still reach you.
- **Tell agents about artifacts.** Adds a short instruction about the tools when an agent session opens. Some providers ignore added instructions, but the tool descriptions say the same thing.
- **Save finished answers automatically.** Reads each agent's final reply when a turn ends and saves the ones that look like a document. It skips turns that changed files or already saved an artifact, replies that look like they contain credentials, child and background agents, and text that is already in the tab. A new version of a document from the same agent replaces the old one. If the settings can't be read, this stays off.

## Data and storage

- Files are copied to `~/.paseo/plugin-data/project-artifacts/<project>/` on the daemon machine, outside your projects. Nothing shows up in git, and archiving a worktree keeps them.
- Every agent in the project can list and read saved artifacts, including auto-saved replies. What an agent reads is sent to that agent's provider, like any other tool result.
- The attach picker shows artifacts from every project on the host, not only the current one, including removed projects whose folder still exists. What you attach or add to a chat is sent to that agent's provider with your prompt.
- Saved items stay after the chat is deleted. Nothing cleans up old artifacts yet; delete them in the tab.
- The plugin makes no network requests. Open and Show in folder start the system's default app.
- `<project>` comes from Paseo's project key. When that key changes (for example after a first push adds a remote, or a repo rename), the artifacts move along on next use.

## Good to know

- Needs Paseo 0.17.4 or newer, and Paseo's tool injection (`daemon.mcp.injectIntoAgents`). Background agents don't get the tools.
- Agents can only save files from their working directory or the temp dir. Files over 200 MB are rejected.
- An agent that can change the project's git remote can reach another project's artifacts.
- Tested on Linux. Open and Show in folder also support macOS and Windows, but haven't been tested there.
