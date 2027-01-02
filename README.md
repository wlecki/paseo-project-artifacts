# Project artifacts

Everything your agents make for you, in one [Paseo](https://paseo.sh) tab. Reports, research notes, charts and spreadsheets stop getting lost in old chats.

<img src="assets/screenshot-explorer.png" alt="Project artifacts with nine files and a Recently removed link" width="440">

## What it does

- Agents save their deliverables. The plugin also saves replies that read like documents when it can check the full turn and finds no file edits.
- One list per project, shared by all its workspaces, so agents can reuse each other's work.
- Preview, open, or add an artifact (or just a selection of it) to a chat.
- Attach any artifact from the composer's attach menu.
- Agents can remove artifacts they no longer need. Paseo asks first unless the agent skips prompts. You can restore them from Recently removed for 30 days.
- When an agent saves a new version over another agent's artifact, the old version goes to Recently removed too.

<img src="assets/screenshot-markdown.png" alt="Markdown preview with the Add to chat options" width="660">

<img src="assets/screenshot-image.png" alt="Preview of a subscriber chart" width="620">

![Project artifacts as a full tab](assets/screenshot-tab.png)

## Install

```bash
paseo plugin install git:wlecki/paseo-project-artifacts
```

Needs Paseo 0.17.4 or newer. To let agents work with artifacts, enable tool injection and use a provider that supports Paseo's plugin tools. The tools work even if the provider skips extra instructions.

Read about [settings and data storage](OVERVIEW.md) or see [what changed](CHANGELOG.md).

## Development

```bash
npm run typecheck   # against the pinned SDK
npm test            # bun test suites, each in its own temp Paseo home
npm run check:sdk   # a scratch copy against the current stable SDK (or pass a version)
```

## License

MIT
