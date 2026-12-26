# packages/coding-agent/src/modes/interactive/components

Rendering units for the TUI: message renderers, selectors/dialogs, tool surfaces, layout helpers. `interactive-mode.ts` (parent dir) drives them; these files never own lifecycle.

## HOTSPOTS

| File | Owns |
|---|---|
| `tree-selector.ts` | `TreeList` + `TreeSelectorComponent`: tree flattening, gutters, active-path, folding, filtering, horizontal viewport, copy/text extraction, label editing |
| `progressive-transcript-container.ts` | Incremental transcript hydration and its watermark |
| `session-selector.ts` | Session tree build/flatten, search/sort/name filtering, loading progress, delete/rename flows |
| `config-selector.ts` | Config browse/edit surface |
| `settings-selector.ts` | Settings browse/mutate surface |
| `ask-user-*.ts` | Question dialog: state, keys, mouse, countdown and async widget |

Cross-cutting fan-in: `DynamicBorder`, `theme`, and `keybinding-hints` are imported by nearly every selector/renderer — a change there reaches most dialogs. Tool rendering is split across `tool-execution.ts` plus renderer/types/images/fallback/boundary modules and is a second coupled cluster.

## WHERE TO LOOK

| Task | File |
|---|---|
| Assistant streaming render | `assistant-message.ts`, `assistant-render-descriptors.ts` |
| Tool call/result render | `tool-execution.ts`, `tool-execution-renderer.ts`, `tool-execution-images.ts`, fallback/boundary modules |
| Footer/status segments | `footer.ts` (format + layout planning) |
| Diff rendering in messages | `diff.ts` (`renderDiff`, intra-line helpers) |
| Markdown/mermaid transforms | `markdown-transform.ts`, `mermaid.ts` |
| Border chrome | `dynamic-border.ts` |
| Key label text | `keybinding-hints.ts` (`keyText`, `keyDisplayText`, `keyHint`) |
| Public component surface for extensions | `index.ts` (barrel) |

## CONVENTIONS

- Components extend `@earendil-works/pi-tui` primitives (`Container`, `Box`, `Loader`, `Editor`, `Component`, `Focusable`) and compose explicit rows/strings styled through `theme`.
- Selectors are callback-driven: `onSelect`/`onCancel` plus mutation/error callbacks, mutable component state, explicit `invalidate()`/`render()`, and configurable `getKeybindings()`.
- Layout is width-aware everywhere: `visibleWidth`, `truncateToWidth`, visual-line truncation, footer planning, bounded render signatures, explicit viewport/anchor math.
- `ProgressiveTranscriptContainer` hydrates only visible/tail content incrementally; input handling must never block during hydration and the progressive watermark never moves backward.
- Pass `DynamicBorder` an explicit color function in components exported for extension use. An extension loaded through jiti gets a separate module cache, where the default color's global `theme` may be undefined.
- The barrel re-exports only the public UI classes; many helpers stay direct-file APIs by design.

## ANTI-PATTERNS

The parent guide's invariants on memoization, stdout, ANSI output, key routing and width/theme/cancellation states all apply here.

- Hiding the tree gutter/current leaf, or dropping required footer model/context segments during truncation.
