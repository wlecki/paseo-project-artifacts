# Changelog

## 1.3.2

- The listing explains that agents can use artifact tools even when their provider skips extra instructions.

## 1.3.1

- On Paseo 0.23, the plugin returns its permission decision before a prompt appears. With auto-approval on, only verified save, list and read requests qualify. Paseo still asks before removal unless your agent skips prompts.
- Automatic capture now checks the whole turn, even if it spans several pages or a newer turn has started. The plugin skips the reply if the agent edited files or the history is incomplete.
