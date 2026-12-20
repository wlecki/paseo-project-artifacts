Everything your agents make for you, in one tab. Reports, research notes, charts and spreadsheets stop getting lost in old chats.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

## How it works

Agents save their deliverables here on their own. When one forgets and answers with a document in the chat, the plugin saves that reply too, marked "auto". The list is shared by every workspace of a project, so agents can find and reuse each other's work.

## What you can do

- Preview Markdown, text and images. Other files open in their default app.
- Add an artifact to a chat as a short reference or as the full text.
- Select part of an artifact and add just that to a chat (desktop and web).
- Attach any artifact from the composer's attach menu.

## Settings

Under Settings → Plugins → Project artifacts, all on by default: approve the artifact tools without asking, tell agents about artifacts, and save finished answers automatically.

## Your data

- Files stay on your machine in `~/.paseo/plugin-data/project-artifacts/`, outside your repos. The plugin makes no network requests.
- Every agent in a project can read its artifacts, and what an agent reads goes to its provider, like any tool result.
- The attach picker lists artifacts from all your projects.
- Saved items stay until you delete them in the tab.

Needs Paseo 0.17.4 or newer, with tool injection on. Tested on Linux.
