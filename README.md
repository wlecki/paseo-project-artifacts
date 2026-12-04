# Project artifacts

A [Paseo](https://paseo.sh) plugin that keeps what your agents make for you in one tab: reports, research notes, charts, mockups, spreadsheets and PDFs. You don't have to dig through old chats to find them.

![Project artifacts in the Explorer, next to the chat](assets/screenshot-explorer.png)

## How it works

- Agents get three tools: `artifacts_save`, `artifacts_list` and `artifacts_read`, and are told to save deliverables without being asked.
- When an agent answers with a standalone document in the chat, the plugin saves that reply too, marked "auto".
- The list is shared by every workspace and worktree of a project, so agents can find and reuse each other's work.
- The tab previews Markdown, text and images. Other files open in their default app.
- "Add to chat" puts a reference or the full text of an artifact into the chat next to the panel.
- "Attach project artifact" in the composer lists artifacts from all projects on the host, newest first, including auto-saved replies and projects removed from Paseo whose folder still exists. The attached text is a snapshot taken when the picker lists it: up to 20 KB of text, or the stored path for images and other files.

![Project artifacts as a full tab](assets/screenshot-tab.png)

Files live in `~/.paseo/plugin-data/project-artifacts/` on the daemon machine, outside your repos. Nothing shows up in git.

## Install

```bash
paseo plugin install git:wlecki/paseo-project-artifacts
```

Needs Paseo 0.17.4 or newer, with plugins enabled. Settings are under Settings → Plugins → Project artifacts.

See [OVERVIEW.md](OVERVIEW.md) for the settings, data handling and known limits.

## License

MIT
