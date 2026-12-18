<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- `compaction.enabled: false` now also stops the proactive context-reduction compaction, which used to pause the running turn with "Paused to compact the conversation" regardless of the setting (oh-my-openagent#17047).
