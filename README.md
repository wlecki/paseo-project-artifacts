# Project artifacts

Everything your agents make for you, in one [Paseo](https://paseo.sh) tab. Reports, research notes, charts and spreadsheets stop getting lost in old chats.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

## What it does

- Agents save their deliverables on their own, and chat replies that read like a document are saved too.
- One list per project, shared by all its workspaces, so agents can reuse each other's work.
- Preview, open, or add an artifact (or just a selection of it) to a chat.
- Attach any artifact from the composer's attach menu.
- Agents can remove artifacts they no longer need. You can restore them from Recently removed for 30 days.
- When an agent saves a new version over another agent's artifact, the old version goes to Recently removed too.

![A Markdown artifact next to the chat](assets/screenshot-markdown.png)

![An image artifact next to the chat](assets/screenshot-image.png)

![Project artifacts as a full tab](assets/screenshot-tab.png)

## Install

```bash
paseo plugin install git:wlecki/paseo-project-artifacts
```

Needs Paseo 0.17.4 or newer. See [OVERVIEW.md](OVERVIEW.md) for settings and how your data is handled.

## Development

```bash
npm run typecheck   # against the pinned SDK
npm test            # bun test suites, each in its own temp Paseo home
npm run check:sdk   # a scratch copy against the current stable SDK (or pass a version)
```

## License

MIT
