Your agents write reports, research notes, charts and spreadsheets. Project artifacts keeps all of them in one tab, so you don't have to dig through old chats to find them.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

Every agent gets three tools: `artifacts_save`, `artifacts_list` and `artifacts_read`. When an agent makes something for you, it saves it here without being asked. Other agents in the project can find it and build on it. Code and project docs stay in your repo as usual.

Agents don't always remember to save. So when an agent finishes a turn, the plugin also reads its final reply, and if the reply looks like a standalone document, it saves it here as Markdown with an "auto" label. The check is strict: it wants a long reply with section headings, and it skips coding and status reports. Some documents are missed; ask the agent to save those. When an agent writes its deliverable to a file in your project instead of saving it, neither the tool nor the capture picks it up (turns that change files are skipped), so ask that agent to save it, or paste the Copy output instructions into its prompt.

## What you get

- One list per project, shared by all its workspaces and worktrees. Newest first, with the agent and workspace that made each item.
- Previews for Markdown, text and images. Other files open in their default app or in their folder.
- Copy, delete, and a live refresh when an agent saves something.
- Works with any agent provider that receives Paseo's tools.

## Settings

All three are on by default, under Settings → Plugins → Project artifacts.

- **Approve artifact tools without asking.** Answers permission prompts for the three artifact tools, so saving doesn't need a click. Prompts for every other tool still reach you.
- **Tell agents about artifacts.** Adds a short instruction about the tools when an agent session opens. Some providers ignore added instructions; the tool descriptions say the same thing, and the Copy output instructions button in the tab gives you the text to paste into a prompt.
- **Save finished answers automatically.** Reads each agent's final reply when a turn ends and writes the ones that look like a document to the artifact store on disk. Like everything in the tab, saved replies can be read by every agent in the project, and they stay after the chat is deleted. It skips turns where the agent changed files or already saved an artifact, replies that look like they contain credentials, replies from child and background agents, and text that is already in the tab. A new version of a document the same agent already saved replaces the old one. If the settings can't be read, this one stays off.

## Where files live

Files are copied to `~/.paseo/plugin-data/project-artifacts/<project>/` on the daemon machine, outside your projects. Nothing shows up in git, and archiving a worktree keeps them. `<project>` comes from Paseo's project key. When that key changes (for example after a first push adds a remote, or a repo rename), the artifacts move along on next use.

## Good to know

- Agents need Paseo's tool injection (`daemon.mcp.injectIntoAgents`). Background agents don't get the tools.
- Agents can only save files from their working directory or the temp dir. Files over 200 MB are rejected.
- An agent that can change the project's git remote can reach another project's artifacts.
- Nothing cleans up old artifacts yet.
