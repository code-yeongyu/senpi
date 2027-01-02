## 2026-12-31 - A multiplexer pane with images keeps one copy of the transcript (senpi#10141)

### What changed

- `packages/tui/src/tui.ts`: a resize is placed by the reported cursor also when the transcript has images. `renderAfterMuxResize` and `renderMuxViewportRepaint` draw image rows themselves (`#frameRows`), delete only the images that were on the screen, and draw an image whole that now begins above the screen; `renderMuxViewportRepaint` no longer refuses a frame with images. Where such a pane still fell back to a full render for deleted rows or an image that cannot be placed, it repaints the screen.
- `packages/tui/src/tui.ts`: a pane resized after the last frame is placed also when it is back at the size of that frame. Terminals with `readPane` (tmux) are left out.

- Known limit: where a multiplexer never answers the cursor question, a resized pane with images can lose rows, as a pane with text only already does.

### Why

- A full render in a pane that keeps its scrollback is a second copy of the transcript there. Three resizes of a herdr-core pane took a session with 25 screenshots from 747 to 2,857 rows.
- A smaller pane drops the rows under the cursor, and nothing drew them again when the size was back before the next frame.

### Why an extension could not handle it

- The main-screen renderer owns the frame and the terminal's rows.

### Expected merge conflict zones

- MEDIUM: `renderAfterMuxResize`, `renderMuxViewportRepaint` and its callers in `doRender`.

## 2026-12-31 - Frames can wait for content that is ready within moments (senpi#10140)

### What changed

- `packages/tui/src/frame-scheduler.ts`: `hold()` keeps requested frames back until every hold is released; they then share one frame. Frames are held for `HOLD_LIMIT_MS` (3 seconds) at most, counted from the first hold: a session with many pictures must not keep the screen and typing waiting. `paintNow` is not held.
- `packages/tui/src/tui.ts`: `holdFrames()` passes the hold on.

### Why

- A main-screen row that scrolled into the terminal's scrollback is not drawn again, so what is painted as a placeholder may stay one for good.

### Why an extension could not handle it

- The renderer owns the frame schedule.

### Expected merge conflict zones

- LOW: one method in `tui.ts` above `setMaxRenderFps`; `frame-scheduler.ts` exists only in this fork.

## 2026-12-29 - imagesStayOff() tells whether images can come back in this run (senpi#10000)

### What changed

- `packages/tui/src/terminal-image.ts`, `packages/tui/src/index.ts`: `imagesStayOff()` is true when the terminal draws no images and nothing in this run turns them on: `terminal.images` or `PI_IMAGE_PROTOCOL` says none, or the terminal has no image protocol. It is false while images are off only for now: set aside with `setCapabilities` (fullscreen in iTerm2), or inside tmux or herdr, where the screen in use, the pane's visibility and the answer to the graphics probe change what a pane shows. The reading of `PI_IMAGE_PROTOCOL` moved into one function that detection shares.

### Why

- `getCapabilities().images` says what is drawn at this moment. Code that drops an image's data for good needs to know that no later moment draws it.

### Why an extension could not handle it

- Capability detection is engine code.

### Expected merge conflict zones

- LOW: two functions above `detectCapabilities`, and one export.

## 2026-12-28 - Fullscreen images survive a terminal that drops them (senpi#9949)

### What changed

- `packages/tui/src/tui-alt-screen.ts`: a full redraw erases row by row instead of with ED 2 while images are uploaded; a placement by id asks the terminal to answer (`q=1`), and an answer that the image is gone sends it again, at most three times for one transmission and anew after the terminal gets the focus back; only answers about images this screen placed are taken, any other reaches the input listeners; images are checked again when the terminal gets the focus back; the offscreen image cache holds 8 MiB of decoded images instead of 64 MiB.
- `packages/tui/src/tui-alt-screen.ts`: while the reader scrolls, an image the terminal does not hold is not sent. Its first row shows `[Image Loading...]` (`IMAGE_LOADING_LABEL`) over the rows it will take, and the frame after the view has rested for `imageSettleMs` (default 120, a new `TuiAltScreenOptions` field; 0 turns it off) sends the images then on screen. Output arriving under a view that follows the end delays nothing.
- `packages/tui/src/terminal-image.ts`: `registerKittyImageMetadata` keeps the transmission of an image whose data (`payloadFingerprint`) and pixel size are unchanged, so a component that renders the same image again is placed by id instead of sent again.
- `packages/tui/src/tui.ts`: `consumeImageReply` hook for the screen that placed the image.
- `packages/tui/src/terminal-image.ts`, `packages/tui/src/components/image.ts`, `packages/tui/src/index.ts`: `renderedImageCellSize` and `imageRows` give the cells of an image before its data is there; `ImageOptions.layoutDimensions` and `ImageRenderOptions.layoutDimensions` lay an image out for other pixels than its own, so a preview takes the cells of the picture it was made from while its own pixels still say what a terminal decodes and where a crop cuts; `getPngDimensions` decodes the header only; `isImageLine`, `imageRows`, `payloadFingerprint` and `IMAGE_LOADING_LABEL` are exported.

### Why

- A Ghostty engine frees every image without a placement on ED 2. The fullscreen renderer deleted the placements, sent ED 2 on each resize and then placed the images by id, so every image shown before a resize became blank rows for good.
- No terminal's retention is a contract: a storage limit, a viewer attached later or a dropped transfer loses images too.
- Scrolling past a run of screenshots sent every one of them, megabytes the reader never saw, and a card painted again after its output was released sent its image again.

### Why an extension could not handle it

- The fullscreen renderer owns the frame and the terminal replies.

### Expected merge conflict zones

- MEDIUM: the frame writer and `prepareKittyScreen` in `tui-alt-screen.ts`.

## 2026-12-29 - A smaller window keeps the lines that arrive in the same frame (senpi#9898)

### What changed

- `tui.ts`: where the terminal keeps its scrollback, a repaint for a smaller height starts at the row where the terminal's own top is now, so the rows above it are written on their way up. A terminal cuts the rows under the cursor first and scrolls only as far as the cursor needs. A taller window is painted as before. In Termux, a theme change that comes with a new height is painted with the next frame.
- `viewport-insert-scroll.ts`: rows are inserted by scrolling only when the scrolled region is taller than the rows that arrive.

### Why

- New rows in the same frame as a smaller pane were never written, so the scrollback lacked them.
- In a pane of four rows, a growing answer lost each new row in the same way.

### Why an extension could not handle it

- The TUI places every frame and owns the terminal's scrollback.

### Expected merge conflict zones

- MEDIUM: the height branch and the pending viewport repaint in `doRender`.
- LOW: the region check in `planViewportInsertScroll`.

## 2026-12-28 - Theme and appearance repaints keep scrollback in multiplexer panes and on Windows (senpi#9960)

### What changed

- `packages/tui/src/tui.ts`: `TuiBase.requestThemeRepaint()` repaints only the visible viewport in regular mode where scrollback is preserved (multiplexer panes and win32), keeping the frame, frame marks and pending resize placement; direct non-Windows terminals and fullscreen keep the full render. The pending viewport branch uses `preserveScrollbackOnResize`, placement keeps a pending theme repaint for the next frame, and that repaint covers every visible row. Rows added in the same frame as a theme change or a regained focus are written on their way up, so the scrollback keeps each of them once.

### Why

- Each light/dark report or theme change forced a full render, which cleared the visible screen and printed the whole transcript again into multiplexer scrollback (and win32), cutting off the previous copy (senpi#9960).
- A repaint after a regained focus overwrote rows that arrived in the same frame, so they never reached the scrollback.
- Two limits stay as they were: with a picture on the screen the whole transcript is printed again, and rows that arrive in the same frame as a smaller pane are still lost (senpi#9898).

### Why an extension could not handle it

- The theme controller owns terminal color reports and committed theme changes; the TUI owns scrollback-preserving rendering and resize placement.

### Expected merge conflict zones

- LOW: `TuiBase.requestThemeRepaint` near `requestRender`, and the pending-viewport branches in `doRender`.

## 2026-12-29 - Keep the live area out of scrollback on a short-frame growth (senpi#9989)

### What changed

- `packages/tui/src/viewport-insert-scroll.ts`: `planViewportInsertScroll` no longer accepts a growth plan unless the visible viewport top advances by exactly `lineCountDelta`, falling back to the ordinary differential render otherwise.
- `packages/tui/test/regression-9985-footer-below-scrollback.test.ts`: virtual-terminal regression and seeded interleaving property test for the footer/live-area invariant.

### Why

- When the previous frame was shorter than the terminal (or its top was kept after a shrink), the insert-scroll path scrolled by `lineCountDelta` while the viewport advanced less, pushing the old editor and footer into native scrollback below the old footer.

### Why an extension could not handle it

- The renderer's frame diff and insert-scroll plan are owned by pi-tui; no extension sees frame rows or terminal scroll regions.

### Expected merge conflict zones

- LOW: `packages/tui/src/viewport-insert-scroll.ts` guard near the viewport-top calculation.

## 2026-11-12 - Loader can animate cached message presentation (senpi#6537)

### What changed

- `packages/tui/src/components/loader.ts`: add optional presentation formatter/interval options, reuse an existing timer when its cadence matches, and stop the independent presentation timer with the loader.

### Why

- `packages/tui/src/components/loader.ts`: long-session status colors must move between slower message-content updates without speeding up decorative frames or rebuilding status content.

### Why an extension could not handle it

- `packages/tui/src/components/loader.ts`: the loader owns its message cache, decorative frames and timer lifecycle; a caller needs a presentation callback at that boundary.

### Expected merge conflict zones

- `packages/tui/src/components/loader.ts`: indicator options, timer restart/stop, and display composition. Existing callers without presentation options retain their previous behavior.

## 2026-12-28 - A resized multiplexer pane neither repeats nor loses text (oh-my-openagent#18077)

### What changed

- `packages/tui/src/resize-placement.ts`: from the cursor position the terminal reports after a resize, finds which rows of the last frame are still on the screen and where the new frame goes on. It replaces `tmux-reflow.ts`, which read the pane of tmux only.
- `packages/tui/src/pane-text.ts`: in tmux, reads the pane and its latest history after a resize and goes on after the last row that is really there. tmux resizes a pane up to 250 ms before its program hears of it, and sometimes reports a wrong cursor after wide characters.
- `packages/tui/src/terminal.ts`: `queryResizedCursor()` sends the standard cursor report request, followed by a status request that marks the end of the answer, and waits at most 250 ms.
- `packages/tui/src/tui.ts`: inside a multiplexer, a frame after any size change waits for that answer and paints from the place found. Rows above it are left as they are; before, they were repainted or cleared. Free rows of a taller pane stay below the text. Without an answer, the visible part is repainted as before.
- `packages/tui/src/tui.ts`, `packages/tui/src/utils.ts`: rows of the main screen are written without trailing spaces that show nothing.

### Why

- herdr-core keeps old rows in its history when a pane grows, tmux pulls them back. The renderer assumed one of the two, so text was repeated in one and lost in the other. Trailing spaces wrapped into empty rows.

### Why an extension could not handle it

- The renderer owns the screen and the terminal's input.

### Expected merge conflict zones

- MEDIUM: `#render()`, `doRender()` and `renderMuxViewportRepaint()` in `tui.ts`.

## 2026-12-23 - Fullscreen paints at the display's refresh rate, with less work per frame

### What changed

- `packages/tui/src/frame-scheduler.ts`, `packages/tui/src/tui.ts`: `FrameScheduler` replaces the five paths that each kept the render flags and timer. Frames that follow each other sit on a fixed grid, so late timers no longer add up. A forced frame also waits for the terminal to take earlier output. In fullscreen, a frame for typed input waits for its slot.
- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/display-refresh-rate.ts`: fullscreen paints at the refresh rate of the display the terminal is on. It reads the rate at start, on focus, on a resize and at most every five seconds while keys arrive. `setMaxRenderFps` is an upper limit over SSH and does not apply otherwise; `maxRenderFps` reports the resulting rate. An unknown rate (SSH, Linux, Windows) counts as 60Hz.
- `packages/tui/src/scroll-region.ts`: a scroll has the terminal move the rows it already shows and writes only the others. Frames with images keep the full write.
- `packages/tui/src/layout.ts`, `packages/tui/src/tui.ts`: `requestRender(false, TRANSCRIPT_RENDER)` asks for a frame that changes only the primary scroll view; everything around it keeps what it rendered last. Any other request renders everything.
- `packages/tui/src/components/markdown.ts`: a reply that grows lexes only the text after its settled blocks. Link definitions, tabs, display math and stateful HTML tags lex the whole text as before.
- `packages/tui/src/ticker-clock.ts`: `steadyInterval`, an interval timer whose lateness does not add up. The clock's tickers faster than its grid use it.
- `packages/tui/src/native-platform.ts`: the helper type gains `getDisplayRefreshRate`.
- `packages/tui/src/index.ts`: exports `TRANSCRIPT_RENDER` and `steadyInterval`.
- `packages/tui/src/wheel-scroll.ts`: the SSH check moved to `ssh-session.ts`.

### Why

- Frames were out of step with displays other than 60Hz and 120Hz, and a scroll rewrote every transcript row and rendered the whole dock again.

### Why an extension could not handle it

- The render scheduler, the alternate screen and the Markdown lexer are internal to the TUI.

### Expected merge conflict zones

- MEDIUM: `requestRender`, `scheduleRender`, `start` and `stop` in `tui.ts`; `paintScreen` in `tui-alt-screen.ts`.
- LOW: `renderLayoutFrame` in `layout.ts`; the lex call in `markdown.ts`.

## 2026-11-21 - Detect Rex terminal Kitty graphics and OSC 8 hyperlinks (senpi#7152)

### What changed

- `packages/tui/src/tmux-image-capability.ts`: adds `isRexTermName` (matching `rex`, `xterm-rex`, and `xterm-rex-*` without matching unrelated substrings) and adds `"rex"` to `TmuxKittyTerminal`, `parseTmuxKittyTerminalOverride`, and `identifyTmuxKittyClient` with placeholder placement.
- `packages/tui/src/terminal-capabilities.ts`: `detectTerminalCapabilities` recognizes Rex via `TERM_PROGRAM=rex` (outside `tmux`/`screen`) or `isRexTermName(TERM)` and returns `{ images: "kitty", trueColor: true, hyperlinks: true, kittyUnicodePlaceholders: true }`. `outerKittyGraphicsMode` also classifies Rex termnames as `"placeholder"`.
- `packages/tui/src/terminal-image.ts`: `detectCapabilitiesFromEnvironment` recognizes Rex via `TERM_PROGRAM=rex` or `isRexTermName(TERM)` and returns `{ images: "kitty", trueColor: true, hyperlinks: true }`.

### Why

- Rex (libghostty-backed terminal multiplexer) sets `TERM_PROGRAM=rex` locally and `TERM=xterm-rex` locally and over SSH (when `TERM_PROGRAM` is not forwarded). Without recognition, both detectors fell back to `{ images: null, hyperlinks: false }`, disabling inline Kitty graphics and clickable OSC 8 links even though Rex supports both including Kitty Unicode virtual placements (`U=1`).

### Why an extension could not handle it

- Terminal capability detection lives in `packages/tui` and runs before extensions load; extensions cannot register built-in terminal matchers in `detectCapabilitiesFromEnvironment`, `detectTerminalCapabilities`, or `decideTmuxImageCapability`.

### Expected merge conflict zones

- LOW: the Ghostty neighbourhood in `packages/tui/src/terminal-capabilities.ts`, `packages/tui/src/terminal-image.ts`, and `packages/tui/src/tmux-image-capability.ts`.

## 2026-12-24 - A slow `@` file search shows what it found, then every match (senpi#9571)

### What changed

- `packages/tui/src/autocomplete.ts`: the recursive `fd` walks behind `@` suggestions are no longer stopped after 800 ms. After `PARTIAL_RESULTS_AFTER_MS` (800 ms) the matches found so far go to the new optional `onPartial` callback of `AutocompleteProvider.getSuggestions`, once, and the walks go on; the returned suggestions hold every match, as before #9536. `RECURSIVE_WALK_LIMIT_MS` is gone. Ranking moved from `getFuzzyFileSuggestions` into `rankFileSuggestions`, unchanged, so both lists use it.
- `packages/tui/src/components/editor.ts`: a typed request shows the partial list and replaces it when the search ends. The row the user moved to stays selected, and stays listed if the whole list ranks it out. An explicit Tab, or an accept on an outdated list, passes no `onPartial` and waits for every match.

### Why

- Since #9536, `@name` could miss a file more than 4 levels deep in a tree too large to read in 800 ms.

### Why an extension could not handle it

- The walk is a private step of the built-in `CombinedAutocompleteProvider`, and replacing a shown list is private to the editor component.

### Expected merge conflict zones

- MEDIUM: `walkDirectoryWithFd`, `getRecursiveEntries` and `getFuzzyFileSuggestions` in `packages/tui/src/autocomplete.ts`.
- LOW: `runAutocompleteRequest` and `applyAutocompleteSuggestions` in `packages/tui/src/components/editor.ts`.

## 2026-12-23 - The recursive `@` file walk is bounded, reads shallow folders first and is reused while typing (senpi#2740)

### What changed

- In a tree too large to read in 800 ms, `@name` no longer finds every file deeper than 4 levels. `@folder/name` still finds them.
- `packages/tui/src/autocomplete.ts`: the recursive `fd` walk behind `@` suggestions uses `RECURSIVE_WALK_THREADS` (3) threads instead of one per core. It reads `SHALLOW_WALK_DEPTH` (4) levels first, then every depth. Both walks share `RECURSIVE_WALK_LIMIT_MS` (800 ms); when it runs out, the paths already printed are offered. A walk that listed every match is kept for `WALK_REUSE_MS` (10 s); a longer query for the same folder narrows it in memory instead of starting `fd` again. The one-level walk still runs for every request.
- `packages/tui/src/components/editor.ts`: after each key or click the editor drops a waiting (debounced or queued) or running autocomplete request whose text or cursor position no longer matches. Before, a space, a deletion or a cursor move left it to run while no list was shown.

### Why

- A query with fewer than 100 matches read the whole start folder, and every keystroke started that walk again.

### Why an extension could not handle it

- The walk is a private step of the built-in `CombinedAutocompleteProvider`, and the request lifecycle is private to the editor component.

### Expected merge conflict zones

- MEDIUM: `walkDirectoryWithFd` and `getFuzzyFileSuggestions` in `packages/tui/src/autocomplete.ts`.
- LOW: the first lines of `handleInput` and the code above `cancelAutocompleteRequest` in `packages/tui/src/components/editor.ts`.

## 2026-12-23 - A terminal can wait for its last write (senpi#9545)

### What changed

- `packages/tui/src/terminal.ts`: `waitForLastWrite(timeoutMs)` settles after `stop()` once everything written is out, or gives up after the bound.
- `packages/tui/src/terminal-backpressure.ts`, `packages/tui/src/private-tty-writer.ts`: a disposed writer reports whether its queue got out or the terminal refused it.

### Why

- A process exit drops what is still queued, the sequences that restore the terminal included.

### Why an extension could not handle it

- The terminal's writers are below the extension API.

### Expected merge conflict zones

- LOW: `dispose` in both writers.

## 2026-12-23 - Native Windows Terminal sessions are recognized (senpi#8493)

### What changed

- `packages/tui/src/terminal.ts`: new `isWindowsTerminalNativeSession` holds on `win32` with a non-blank `WT_SESSION` and no SSH or multiplexer. The SSH and multiplexer check moved out of `isDirectWslInteropSession` into a private `isDirectTerminalSession` that both use.
- `packages/tui/src/index.ts`: exports `isWindowsTerminalNativeSession`.

### Why

- Windows Terminal sends an empty bracketed paste for Ctrl+V on an image-only clipboard on native Windows too, and nothing could tell that session apart.

### Why an extension could not handle it

- Terminal detection is part of `packages/tui`, and the editor needs it before extensions see the input.

### Expected merge conflict zones

- LOW: next to `isDirectWslInteropSession` and `isWindowsTerminalWslSession` in `packages/tui/src/terminal.ts`.

## 2026-12-22 - Coalesce scheduled TUI frames under stdout write backpressure (senpi#3926, PR #9405)

### What changed

- `packages/tui/src/terminal-backpressure.ts`: added `WriteBackpressureTracker` to record `false` returns from terminal writes, wait for a single `drain` event, and clean up on `dispose()`.
- `packages/tui/src/private-tty-writer.ts`: new; on Bun/POSIX it writes to its own descriptor of the terminal behind fd 1 without blocking and hands the rest to an async `fs.write` once the terminal is full. If the terminal cannot be reopened, the ordinary blocking path stays.
- `packages/tui/src/stdout-tty.ts`: new; finds and reopens that terminal and checks it by `st_rdev`. macOS derives `/dev/ttysNNN` from the device number. No process is started; when the path does not match, the ordinary blocking path stays.
- `packages/tui/src/terminal.ts`: added optional `isWriteBackpressured()`, `onWriteDrain()` and `waitForWriteDrain()` to `Terminal`, wired `WriteBackpressureTracker` into `ProcessTerminal.rawWrite()`, the external stdout guard and `stop()`. `stop()` restores raw mode only after the drain while output is blocked, because `setRawMode()` waits for the output queue.
- `packages/tui/src/tui.ts`: deferred `scheduleRender()` and `commitExpeditedRender()` while stdout is backpressured and flushed one coalesced frame on `drain`; cancelled pending drain waits in `stop()`.

### Why

- After #7353 removed `ESC[3J` from Windows catch-up replay, `ProcessTerminal.rawWrite()` still discarded `process.stdout.write() === false`, letting streaming updates queue unbounded superseded frames into a stalled stdout/ConPTY stream.

### Why an extension could not handle it

- Frame scheduling and stdout write backpressure live inside `ProcessTerminal` and `TuiBase`.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` around `rawWrite` and `stop`; `packages/tui/src/tui.ts` around `scheduleRender`, `commitExpeditedRender`, and `stop`.

## 2026-12-22 - Reuse uploaded Kitty image data during main-screen scrollback replay (senpi#8496, PR #9404)

### What changed

- `packages/tui/src/terminal-image.ts`: added `deleteKittyImagePlacement(imageId)` (`a=d,d=i`) to remove visible Kitty placements without freeing uploaded image data.
- `packages/tui/src/main-screen-kitty-cache.ts`: added `MainScreenKittyCache` to track uploaded `(imageId, transmissionGeneration)` entries on the main screen and emit placement-only `a=p` commands for retained images during scrollback replay while freeing removed images with `a=d,d=I`.
- `packages/tui/src/tui.ts`: wired `MainScreenKittyCache` into `renderScrollbackReplay()`, `fullRender()`, `deleteKittyImages()`, `resetForcedRenderState()`, and `stop()`.

### Why

- `renderScrollbackReplay()` unconditionally emitted `a=d,d=I` and retransmitted every image's full base64 `a=T` payload, amplifying image-heavy session replays to ~208 MB per replay.

### Why an extension could not handle it

- Scrollback replay and Kitty image lifecycle commands are assembled inside `TuiBase`.

### Expected merge conflict zones

- LOW: `packages/tui/src/tui.ts` around `renderScrollbackReplay`, `deleteKittyImages`, `fullRender`, and `stop`; `packages/tui/src/terminal-image.ts` next to `deleteKittyImage`.

## 2026-12-22 - Repaint only the viewport on non-mux Windows terminal resize (senpi#3405, PR #9402)

### What changed

- `packages/tui/src/mux.ts`: added `shouldPreserveScrollbackOnResize(preserveMuxScrollback, platform)` returning `true` for multiplexer sessions and `win32`.
- `packages/tui/src/tui.ts`: width-change and height-change branches in `doRender()` use `shouldPreserveScrollbackOnResize(preserveMuxScrollback)` so non-multiplexer Windows resizes take `renderMuxViewportRepaint` instead of `fullRender`.

### Why

- Because `fullRender` skips `ESC[3J` on `win32`, every width or height resize in bare Windows Terminal emitted `ESC[2J ESC[H` followed by the entire transcript, appending another full copy to scrollback on every resize.

### Why an extension could not handle it

- Resize handling is internal to `TuiBase.doRender()` and is not exposed to extensions.

### Expected merge conflict zones

- LOW: `packages/tui/src/tui.ts` width-change and height-change branches of `doRender()`, and `packages/tui/src/mux.ts`.

## 2026-12-22 - Recognize herdr and Herdr.app panes as multiplexer sessions (senpi#6247, PR #9401)

### What changed

- `packages/tui/src/mux.ts`: `isMultiplexerSession()` now returns `true` when `HERDR_PANE_ID`, `HC_TERMINAL_ID`, or `HERDR_ENV === "1"` is set, routing herdr and Herdr.app resizes through viewport repaint instead of full screen/scrollback clear.

### Why

- Resizing a split or side panel in herdr or Herdr.app triggered `fullRender(true, true)` (`ESC[2J` + `ESC[3J`), causing visible flicker and wiping scrollback.

### Why an extension could not handle it

- Multiplexer detection runs inside `@earendil-works/pi-tui`'s core render loop before extension hooks.

### Expected merge conflict zones

- LOW: `packages/tui/src/mux.ts` (`isMultiplexerSession`).

## 2026-12-22 - Guard dead-terminal stdout writes during shutdown and setTitle (senpi#8006, PR #9400)

### What changed

- `packages/tui/src/terminal-dead-io.ts`: extracted dead-terminal error classification (`EIO`, `EPIPE`, `ENOTCONN`, numeric errnos 5/32, and Bun message fallback), ref-counted stdin/stdout dead-terminal error dispatchers, and `writeTerminalOutput()`.
- `packages/tui/src/terminal.ts`: routed `ProcessTerminal.rawWrite()` through `writeTerminalOutput()` and armed the ref-counted `process.stdout` dead-terminal error dispatcher across `start()`, the post-`stop()` grace window, and post-`stop()` writes (`setTitle()`), while keeping non-dead errors (`EBADF`, `EINVAL`) propagating; guarded `restoreOnExit()` raw-mode restoration.

### Why

- Closing a controlling PTY (for example a VS Code terminal or tmux pane) during shutdown/dispose caused `setTitle()` -> `rawWrite()` -> `process.stdout.write()` to raise an unhandled `EIO` (`uncaughtException` on Node, `unhandledRejection` on Bun) after `InteractiveMode.stop()` had already unregistered its stdio error handler.

### Why an extension could not handle it

- `ProcessTerminal.rawWrite()` and stream error dispatchers live inside the core terminal transport; extensions cannot intercept or wrap internal terminal writes.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` around `rawWrite`, `start`, `stop`, and `restoreOnExit`.

## 2026-12-19 - Keep the cursor marker inside text with the hardware cursor shown (senpi#9016)

### What changed

- `packages/tui/src/components/editor-line-render.ts`: `renderEditorLine()` makes the cursor grapheme its own fragment whenever the cursor is inside the text, so `cursor.marker` is emitted there with or without a fake cursor; reverse video is applied only when a fake cursor is drawn.

### Why

- With `showHardwareCursor: true` the editor passes `drawFakeCursor: false`, an interior cursor position was not a cut point, no marker was written and the frame hid the hardware cursor (#6890). Terminals that place the IME window at the hardware cursor lost that position too.

### Why an extension could not handle it

- Row composition and cursor-marker placement happen inside the `Editor` render path in `packages/tui`; extensions only see the rendered rows.

### Expected merge conflict zones

- LOW: `packages/tui/src/components/editor-line-render.ts` is fork-only and only `renderEditorLine()` changed.

## 2026-11-19 - Preserve fullscreen Kitty images on redraw (senpi#6968)

### What changed

- `packages/tui/src/tui-alt-screen.ts`: redraw Kitty placements after text and invalidate images when a covered row changes. Split complete cursor-stationary physical placements from safely measurable row text, including composed OSC 8 hyperlinks, preserving their anchor and contiguous transfer chunks.

### Why

- `packages/tui/src/tui-alt-screen.ts`: later row writes, including text after a stationary placement on its own row, could erase parts of a Kitty image.

### Why an extension could not handle it

- `packages/tui/src/tui-alt-screen.ts`: fullscreen frame ordering and image invalidation are owned by the renderer.

### Expected merge conflict zones

- `packages/tui/src/tui-alt-screen.ts`: fullscreen image redraw detection and frame output.

## 2026-12-21 - Cut Intl.Segmenter and rescan overhead from visibleWidth and wrapTextWithAnsi (senpi#9360)

### What changed

- `packages/tui/src/utils.ts`: delegate grapheme-window width measurement to `grapheme-width-cache.ts`, add a single-pass printable-ASCII wrap fast path (`wrap-ascii.ts`), replace string-slicing tokenization with index-based `tokenizeLineWithAnsi` (`wrap-tokens.ts`) so each wrapped row slices once without building intermediate word ropes, cache `AnsiCodeTracker.getActiveCodes()`, parse SGR parameters without regex allocations, and remove intermediate segment arrays in `breakLongWord`.
- `packages/tui/src/grapheme-width-cache.ts`, `packages/tui/src/wrap-ascii.ts`, `packages/tui/src/wrap-tokens.ts`: cohesive fast-path helpers extracted from `utils.ts` for bounded BMP/astral width, joining, and CJK-break caches, single-pass printable-ASCII wrapping, and allocation-free ANSI token indexing.

### Why

- `visibleWidth` and `wrapTextWithAnsi` accounted for ~40% of CPU samples on 5,000-line mixed transcripts due to per-character `Intl.Segmenter` calls, character-by-character token concatenation, and repeated width rescans.

### Why an extension could not handle it

- Width measurement and ANSI-aware line wrapping are core TUI layout primitives executed on every transcript frame and resize.

### Expected merge conflict zones

- LOW: `packages/tui/src/utils.ts` (net -13 pure LOC vs base; new fast-path helpers live in dedicated fork modules) and its parity tests.

## 2026-12-21 - Bound rendered image lines in a shared BoundedCache and release on dispose (senpi#9313)

### What changed

- `packages/tui/src/components/image.ts`: move per-instance `cachedLines` into a shared `BoundedCache` (`image.rendered-lines`, 8 MiB / 16 entries) charged to `boundedCacheTotals()` and add `dispose()` to release cached lines and `base64Data`.

### Why

- Multi-day TUI sessions with frequent screenshot tool results retained unbounded Kitty/iTerm2 encoded escape sequences per `Image` instance.

### Why an extension could not handle it

- `Image` is a core `@earendil-works/pi-tui` rendering component.

### Expected merge conflict zones

- LOW: `packages/tui/src/components/image.ts`.

## 2026-12-20 - Keep Kitty images in history when a panel covers their visible tail (senpi#9211)

### What changed

- `packages/tui/src/terminal-image.ts`, `packages/tui/src/components/image.ts`, `packages/tui/src/tmux-image-probe.ts`, `packages/tui/src/tui.ts`: Use Unicode placeholders for regular-screen images on Kitty and eligible RGB tmux clients. Clip the text cells and keep the backing upload out of physical placement cleanup. Refresh cached rows when terminal capabilities change.

### Why

- A physical placement starting above the viewport could cover panel text. Deleting it would erase the part already in scrollback.

### Why an extension could not handle it

- The renderer owns the image upload, terminal detection and overlay diff.

### Expected merge conflict zones

- `packages/tui/src/terminal-image.ts`, `packages/tui/src/components/image.ts`, `packages/tui/src/tmux-image-probe.ts`, `packages/tui/src/tui.ts`: regular image capabilities, cached rows and virtual uploads.

## 2026-12-20 - Keep overlays visible across terminal images (senpi#9203)

### What changed

- `packages/tui/src/tui.ts`, `packages/tui/src/terminal-image.ts`, `packages/tui/src/overlay-images.ts`: Suppress intersecting physical placements before diffing. For adjacent images on the same row, compose text first and restore the placement at its display column. Keep multiplexed uploads and deletes wrapped.

### Why

- An image command could bypass the overlay on its anchor row or remain visible through a panel on a lower row.

### Why an extension could not handle it

- Only the compositor sees both panel bounds and the terminal image footprint.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`, `packages/tui/src/terminal-image.ts`, `packages/tui/src/overlay-images.ts`: overlay composition and physical image placement.

## 2026-12-20 - Generate Kitty image IDs in the positive signed range (senpi#9204)

### What changed

- `packages/tui/src/terminal-image.ts`: Limit generated IDs to 1 through 2147483647 without rewriting IDs supplied by callers.

### Why

- The upper half of the generated range overflowed terminals that parse Kitty IDs as signed 32-bit integers.

### Why an extension could not handle it

- The shared allocator chooses protocol identifiers before any terminal writes.

### Expected merge conflict zones

- `packages/tui/src/terminal-image.ts`: allocateImageId.

## 2026-12-20 - Present the fullscreen switch and first frame together (senpi#9125)

### What changed

- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/tui.ts`, `packages/tui/src/terminal.ts`: Prepare the first layout before switching buffers. Acquire raw input before writing the switch and frame in one synchronized update. Preserve the inherited input mode through restart and restore it on stop.

### Why

- Entering fullscreen separately exposed an empty screen before the prompt. Painting before raw input was active could also swallow the first Ctrl+D as terminal EOF.

### Why an extension could not handle it

- The screen and terminal owners control input acquisition and the first buffer switch.

### Expected merge conflict zones

- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/tui.ts`, `packages/tui/src/terminal.ts`: fullscreen startup and raw mode ownership.

## 2026-12-20 - Anchor regular resize to live tmux rows (senpi#9137)

### What changed

- `packages/tui/src/tui.ts`, `packages/tui/src/tmux-reflow.ts`, `packages/tui/src/terminal.ts`: Use the visible pane and real cursor to locate the live suffix after native reflow. Carry that boundary through focus repaints and reject clicks on padding. Leave plain terminals and fullscreen alone.

### Why

- tmux reflows its grid before delivering the resize. Repainting the last screenful by row count could overwrite a live line or print committed history again.

### Why an extension could not handle it

- Only the renderer can correlate the previous cursor and hard rows with the pane after native reflow.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`, `packages/tui/src/tmux-reflow.ts`, `packages/tui/src/terminal.ts`: tmux resize sampling and viewport repaint.

## 2026-12-20 - Synchronize the recovery scroll after an external write (senpi#9126)

### What changed

- `packages/tui/src/tui-main-screen.ts`, `packages/tui/src/tui.ts`: Include the recovery newline in the first non-clearing frame. Cancel queued or deferred catch-up of the displaced geometry without releasing active replay holds.

### Why

- A standalone newline moved the screen before the new frame. A stale replay could also erase the diagnostic and earlier history.

### Why an extension could not handle it

- Only the screen renderer owns diagnostic invalidation and pending transcript replay.

### Expected merge conflict zones

- `packages/tui/src/tui-main-screen.ts`, `packages/tui/src/tui.ts`: external-write recovery and first paint.

## 2026-12-20 - Route paging keys to focused lists before the transcript (senpi#9129)

### What changed

- `packages/tui/src/tui.ts`, `packages/tui/src/components/editor.ts`, `packages/tui/src/components/select-list.ts`, `packages/tui/src/tui-alt-screen.ts`: Let focused components claim keyboard navigation and page autocomplete by its visible size. Preserve wheel, search and overlay routing.

### Why

- Fullscreen handled page shortcuts before the active selector could see them. Remapping could also run an application shortcut instead of paging.

### Why an extension could not handle it

- Keyboard interception precedes component dispatch inside the built-in viewport.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`, `packages/tui/src/components/editor.ts`, `packages/tui/src/components/select-list.ts`, `packages/tui/src/tui-alt-screen.ts`: page routing and active list state.

## 2026-12-20 - Keep fullscreen selections attached to their source across reflow (senpi#9123)

### What changed

- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/components/markdown.ts`, `packages/tui/src/components/text.ts`, `packages/tui/src/selection-range.ts`, `packages/tui/src/selection-source.ts`: Remap grapheme endpoints through the selected source document, preserving direction and copy text. Report unavailable source instead of guessing a replacement.

### Why

- After wrapping or transcript movement, saved cell coordinates could refer to a different word or an identical-looking message.

### Why an extension could not handle it

- Only the renderer knows the selected cells and their deferred document mappings.

### Expected merge conflict zones

- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/components/markdown.ts`, `packages/tui/src/components/text.ts`, `packages/tui/src/selection-range.ts`, `packages/tui/src/selection-source.ts`: selection projection and source mappings.

## 2026-12-20 - Show unresolved Markdown destinations as text (senpi#9149)

### What changed

- `packages/tui/src/components/markdown.ts`: Use the visible fallback for links without a self-contained URL. Preserve file URLs and custom schemes.

### Why

- OSC 8 carries no Markdown base. A relative destination was hidden from readers behind an unusable target.

### Why an extension could not handle it

- The Markdown component emits terminal hyperlinks while resolving source spans.

### Expected merge conflict zones

- `packages/tui/src/components/markdown.ts`: Markdown link rendering.

## 2026-12-20 - Skip redundant frames after painting an empty screen (senpi#9133)

### What changed

- `packages/tui/src/tui.ts`: Use uninitialized geometry to identify the first paint, retaining the forced repaint sentinel.

### Why

- An empty committed document looked like an unpainted screen and emitted a row clear on every idle render.

### Why an extension could not handle it

- The renderer owns committed dimensions and frame scheduling.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: first paint detection.

## 2026-12-20 - Decode shifted input consistently across editor controls (senpi#9130)

### What changed

- `packages/tui/src/keys.ts`, `packages/tui/src/components/input.ts`, `packages/tui/src/components/editor.ts`, `packages/tui/src/keybindings.ts`: Use shared printable decoding, exclude DEL, C1 and unmapped Kitty functional keys after keypad mapping, and move shifted deletion to configurable defaults.

### Why

- The input lost xterm characters and accepted encoded controls as text. The editor bypassed remapped deletion bindings.

### Why an extension could not handle it

- Built-in components dispatch decoded keys and resolve defaults internally.

### Expected merge conflict zones

- `packages/tui/src/keys.ts`, `packages/tui/src/components/input.ts`, `packages/tui/src/components/editor.ts`, `packages/tui/src/keybindings.ts`: printable key decoding and deletion bindings.

## 2026-12-20 - Remove unconsumed cursor markers from terminal text (senpi#9127)

### What changed

- `packages/tui/src/tui.ts`: Strip remaining private markers at the three text normalization cache misses. Keep the active cursor decision and image handling unchanged.

### Why

- Cursor extraction consumes just the selected marker. Additional markers survived normalization and leaked into output and history.

### Why an extension could not handle it

- The final marker choice is made after component and overlay composition.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: text normalization cache misses.

## 2026-12-20 - Bound physical cursor columns to the last terminal cell (senpi#9128)

### What changed

- `packages/tui/src/tui.ts`, `packages/tui/src/tui-alt-screen.ts`: Clamp the physical column before encoding and caching it in both renderers. Keep logical insertion positions unchanged.

### Why

- An insertion point after a full row is valid in the editor but one column beyond the terminal when encoded as CHA or CUP.

### Why an extension could not handle it

- The renderer owns physical cursor movement and its cache.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`, `packages/tui/src/tui-alt-screen.ts`: CHA and CUP column bounds.

## 2026-12-20 - Restore owned terminal modes on direct process exit (senpi#9122)

### What changed

- `packages/tui/src/tui.ts`, `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/terminal.ts`: Arm a synchronous exit handler before acquisition, track protocol ownership and leave it armed through transcript replay. Release the keyboard stack on its original screen and restore raw mode even if output fails.

### Why

- An exit or uncaught exception can skip normal stop entirely or interrupt a fullscreen handoff.

### Why an extension could not handle it

- Only the terminal and screen owners know which protocols and buffers to release.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`, `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/terminal.ts`: start, stop and synchronous exit restoration.

## 2026-12-20 - Keep fullscreen readers on the same message across reflow (senpi#9110)

### What changed

- `packages/tui/src/components/scroll-view.ts`, `packages/tui/src/components/reading-anchor.ts`, `packages/tui/src/layout.ts`, `packages/tui/src/tui.ts`: Keep a child address and logical text offset across width changes. Reuse the painted child spans and retain the projected viewport before painting the first resized frame. Explicit movement replaces the anchor.

### Why

- A physical row offset points at different text after wrapping changes. Clamping could also turn tail following back on.

### Why an extension could not handle it

- Only the layout and retention owners can address the previous painted child before it reflows.

### Expected merge conflict zones

- `packages/tui/src/components/scroll-view.ts`, `packages/tui/src/components/reading-anchor.ts`, `packages/tui/src/layout.ts`, `packages/tui/src/tui.ts`: scroll layout preparation, measured child spans and reading address.

## 2026-12-20 - Continue typing after prefilled single-line input (senpi#9131)

### What changed

- `packages/tui/src/components/input.ts`: Place the cursor at the end of the prefill and separate subsequent edits from earlier typing, kills and yanks. Save changed ordinary values for undo, not programmatic secret replacements.

### Why

- Clamping the old cursor often put it at the start of a new value. The previous edit state also leaked across replacements.

### Why an extension could not handle it

- Only Input owns the cursor, undo history and kill or yank state.

### Expected merge conflict zones

- `packages/tui/src/components/input.ts`: Input.setValue and undo boundaries.

## 2026-12-20 - End bare Markdown links before CJK punctuation (senpi#9132)

### What changed

- `packages/tui/src/components/markdown.ts`: Re-lex the bare URL prefix before the first CJK separator. Let the same tokenizer handle ASCII punctuation and www normalization, following pi 58df9e53.

### Why

- The default tokenizer consumed punctuation and following prose into the link, preventing the remaining Markdown from being parsed.

### Why an extension could not handle it

- The inline lexer has already consumed the suffix by the time link styling runs.

### Expected merge conflict zones

- `packages/tui/src/components/markdown.ts`: MarkdownTokenizer.url and punctuation handling.

## 2026-12-20 - Avoid repeating oversized hyperlink targets on wrapped rows (senpi#9120)

### What changed

- `packages/tui/src/terminal-image.ts`: Keep the styled label but omit OSC 8 for destinations longer than 8,192 UTF-16 units, following pi 58df9e53.

### Why

- Each wrapped row reopens its hyperlink. Repeating the full destination on every row makes a long bare URL produce quadratic terminal output.

### Why an extension could not handle it

- Components share one OSC 8 emitter. A caller cannot intercept target reopening during wrapping.

### Expected merge conflict zones

- `packages/tui/src/terminal-image.ts`: hyperlink and the OSC 8 delimiters.

## 2026-12-20 - Restore the shell when fullscreen transcript rendering throws (senpi#9121)

### What changed

- `packages/tui/src/tui-alt-screen.ts`: Prepare a minimal synchronized shell restore and substitute the transcript only after rendering succeeds. Restore the saved capabilities and write once on either path.

### Why

- The screen was marked inactive before the exit transcript was built. A throwing layout root skipped the only buffer restore and retry could no longer release it.

### Why an extension could not handle it

- Only the fullscreen owner can restore the saved terminal capabilities and select the normal buffer.

### Expected merge conflict zones

- `packages/tui/src/tui-alt-screen.ts`: afterTerminalStop and exit transcript construction.

## 2026-12-20 - Preserve emoji at bounded terminal write boundaries (senpi#9109)

### What changed

- `packages/tui/src/tui.ts`: Advance to the end of the slice actually written. The size cap and synchronized frame boundaries stay unchanged.

### Why

- When a boundary fell between surrogate halves, the first slice backed up but the next still advanced by a full chunk. That skipped the high surrogate.

### Why an extension could not handle it

- Extensions supply complete lines; only the renderer knows which slice reached the terminal.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: writeBounded and its chunk-size limit.

## 2026-12-19 - Restore a transient terminal report after the last prompt in a frame (senpi#9046)

### What changed

- `packages/tui/src/tui.ts` keeps the current encoded OSC 7501 report on the renderer. It restores working or blocked once after an emitted OSC 133 A prompt start. `packages/tui/src/tui-alt-screen.ts` uses the same rule on its final output, after removing transcript boundaries.

### Why

- A prompt start clears working and blocked. Checking the actual output in `packages/tui/src/tui.ts` and `packages/tui/src/tui-alt-screen.ts` avoids duplicate writes for unchanged rows or marks the renderer removed.

### Why an extension could not handle it

- Only `packages/tui/src/tui.ts` and `packages/tui/src/tui-alt-screen.ts` see which marks reached the terminal and can restore the report before synchronized output ends.

### Expected merge conflict zones

- Keep the report after the last prompt and before the frame ends in `packages/tui/src/tui.ts` and `packages/tui/src/tui-alt-screen.ts`, alongside the pending title.

## 2026-12-18 - Render tall stacks and preserve sparse selection sources (senpi#8924)

### What changed

- `packages/tui/src/components/v-stack.ts` joins visible child arrays and slices only clipped rows.
- `packages/tui/src/components/spacer.ts` shares blank rows and their padding markers with the stack.
- `packages/tui/src/tui.ts` batches the text and records selection sources against the original children.

### Why

- Expanding every row into a function call threw on long transcripts. Copying intermediate batches also filled the gaps in sparse selection metadata.

### Why an extension could not handle it

- The renderer owns row composition and source offsets before a terminal or extension can consume the frame.

### Expected merge conflict zones

- Check `VStack.render`, the blank rows in `Spacer.render` and `joinLineArrays` when merging changes to row allocation or selection.

## 2026-10-04 - A space closes an unquoted @ or Tab path picker

### What changed

- `packages/tui/src/components/editor.ts`: `insertCharacter()` cancels the picker when a whitespace character is typed while `isUnquotedPathPicker()` holds (an unquoted `@` prefix or a forced Tab path list) instead of re-querying. Quoted paths (`@"My Docs/`) and other trigger lists still re-query.

### Why

- The re-query found an empty token after the space and listed the working directory, so `@~/Developer/` followed by a space opened an unrelated directory picker. An unquoted token already ends at whitespace, and paths with spaces complete in quoted form.

### Why an extension could not handle it

- Typed-character handling and the open picker's state are private to `Editor`.

### Expected merge conflict zones

- `packages/tui/src/components/editor.ts`: the autocomplete branch at the end of `insertCharacter()`.

## 2026-12-16 - Text keeps its wrap for unchanged text and re-wraps only a grown last line (senpi#8802)

### What changed

- `packages/tui/src/components/text.ts`: `setText` with the current text returns without dropping the wrapped lines or moving the render revision. `render` records the last wrap (`WrapState`). When the new text keeps every line of the last wrapped text before its last line, at the same width, `render` keeps those rows and wraps only from that line on, prefixed with the ANSI codes active at its start (`splitLinesWithAnsi`), and expands tabs only in that part. `lastLineStartOf` looks for a carriage return only after the last line feed. The result is exactly what a fresh wrap renders. `invalidate()`, `setCustomBgFn()` and an empty text drop the recorded wrap.

### Why

- A streaming write card shown expanded set its whole, growing text on every delta, and `Text` wrapped all of it again, which is O(n²) over the stream. For the doriterm#3866 write shown expanded (33 interleaved rounds against main, medians), the characters passed to `wrapTextWithAnsi` fell from 21.7 M to 0.27 M. Callers that set unchanged text on every rebuild, such as the edit and write cards, wrapped it again too. Rendered lines are byte-identical to a fresh `Text`.

### Why an extension could not handle it

- `Text` is the TUI's base text component, and the re-wrap happens inside its `render`.

### Expected merge conflict zones

- MEDIUM: `setText`, the wrapping and padding part of `render`, and the new `WrapState`, `lastLineStartOf`, `expandTabs` and `wrapGrownText` in `components/text.ts`.

## 2026-12-16 - Box pads again only the rows whose child line changed (senpi#8802)

### What changed

- `packages/tui/src/components/box.ts`: when the width and the sampled background match the last render, a child line that is unchanged at its index keeps the padded row it had. Only changed lines are padded and given the background again. The rows are byte-identical to a fresh box's.

### Why

- Any changed row made the box pad and color every row again. A streaming tool card changes one or two rows per delta, so its box repainted the whole card each time: the largest per-delta cost of a streaming write or apply_patch card. A resize does the same main-thread work as before (nothing can be reused at a new width).

### Why an extension could not handle it

- `Box` is the TUI's base padded container, and the repaint happens inside its `render`.

### Expected merge conflict zones

- LOW: the padding loop in `render` in `components/box.ts`.

## 2026-12-15 - A frame no longer copies line sources or the held frame, and composite revisions compare in place (senpi#8770)

### What changed

- `packages/tui/src/selection-source.ts`: `deferLineSources(chunks, to, rowOffset)` records that `to` holds `chunks` one after another from `rowOffset`, instead of copying their line sources row by row. A join's copies run, in the order the joins were recorded, the first time anything reads or writes that array's sources (`getLineSources`, `setLineSource`, `copyLineSources` from or into it, `resolveSourceSelection`). `setLineSources` drops them, as it replaced the eager copies' result. The result is the mapping the eager copies produced, holes and over-long mappings included: the same `copyLineSources` loop runs over the same chunks with the same target length, and published arrays keep their sources. Until then `to` keeps its chunks alive, so a long-lived array must name the arrays it was made of, not an earlier join of them.
- `packages/tui/src/tui.ts`:
  - `joinLineArrays` records its chunks with one `deferLineSources` call instead of copying their line sources, so a join costs one native concat and one record however many rows carry provenance.
  - `applyViewportLineResets`: a frame whose raw rows all equal the held frame returns the held normalized frame itself instead of a copy of it. Such a frame changes nothing, so it writes nothing and commits nothing (the catch-up replay and the multiplexer repaint commit the same rows they read). Its published stable rows become the held ones, so the next frame skips comparing them even when the frame that published that array committed nothing.
  - `CompositeRevision.read` compares the children's revisions with the recorded ones in place and makes a new array only from the first revision that differs. A clock that moved anywhere makes every container re-read its children, and each read allocated an array before.
- `packages/tui/src/index.ts`: exports `deferLineSources`.
- `scripts/realm-census.json`: classifies the new module-level `deferred` map of `selection-source.ts` as per-copy-safe, like its `sources` map.

### Why

- A long session made every frame pay for its whole history. On the deterministic r22 harness (a realistic transcript of user prompts, CJK Markdown answers, read/grep exploration groups, edit diffs and bash output; the 1,000,000-line scrollback setting; 120x40), the render time of one frame grew by 62 to 430 us per 5,000 lines of history in every operation but resize, which rewrites the history by design, and a frame that changed nothing cost 433 us on the main screen and 665 us in fullscreen at 30,000 lines. A sampling profile put the per-chunk line-source copy in `joinLineArrays` first (13-29% of samples) and the frame copies' allocations behind most of the GC.
- At 30,000 lines, with these changes and the transcript changes in the `packages/coding-agent/src/modes/interactive/changes.md` entry of the same date, render time per frame went down as follows (medians of 6 interleaved reps per side):
  - Main screen: idle 433 -> 132 us, status tick 450 -> 134 us, a tool card landing 1,610 -> 716 us, a card toggle 1,433 -> 641 us, a streamed answer 1,185 -> 276 us, the doriterm#3866 patch print 573 -> 293 us. Growth per 5,000 lines fell from 69-217 us to 17-73 us.
  - Fullscreen: idle 665 -> 382 us, status tick 882 -> 413 us, a tool card landing 3,264 -> 1,581 us, a card toggle 2,801 -> 1,800 us, scrolling 1,431 -> 541 us, a streamed answer 1,488 -> 616 us, the patch print 1,184 -> 590 us. Growth per 5,000 lines fell from 62-430 us to 15-233 us.
  - Resize rewrites the history at the new width and is unchanged: 210 -> 213 ms on the main screen and 300 -> 299 ms in fullscreen, inside run-to-run spread.
- Output is unchanged. The r22 harness rendered one scripted session (load, idle and status-tick frames, a tool-card toggle, fullscreen page/wheel/home/end scrolling, a 120x40 -> 80x24 -> 120x40 resize, the doriterm#3866 137-line apply_patch print streamed in 40-character deltas, and a streamed answer) through a snapshot of HEAD and the same snapshot with only the changed files, at 5,000, 10,000, 15,000, 20,000 and 30,000 lines, on the main screen and in fullscreen: every frame's bytes were equal (10 runs, 1,610 to 1,811 frames each). Making the fullscreen prefix ignore retention flips failed it at 15,000 and 30,000 lines.

### Why an extension could not handle it

- The copies and comparisons run inside `joinLineArrays`, `TuiBase.doRender` and `CompositeRevision`; no extension hook sees how a frame is joined, normalized or compared.

### Expected merge conflict zones

- LOW: `joinLineArrays` (one call); the no-change early return at the top of the bounded path in `applyViewportLineResets`; the body of `CompositeRevision.read`; the `deferred` map, `mappingOf` and `deferLineSources` in `selection-source.ts` and the `mappingOf` reads in its four readers; one export line in `index.ts`.

## 2026-12-15 - A key typed during a turn no longer replays the whole scrollback for rows that are still streaming (doriterm#3866, senpi#8770)

### What changed

- `packages/tui/src/tui.ts`: `#scrollbackStale` records what held frames left stale. It is `"settled"` when a held frame changed a row of the settled rows the previous frame published (`publishStableRows`), or when that frame published none. It is `"live"` when held frames changed only rows below them. While the scrollback hold is on (a turn), a key press catches up only `"settled"` staleness. Once the hold is released (the first key after the turn, `"until-input"`) or was never set, a key catches up any staleness, as before. A catch-up that a resize frame deferred keeps its claim (`"settled"`).

### Why

- doriterm#3866: a streaming card taller than the viewport (an apply_patch box of 150-250 character lines at 80 columns) changes its header, above the viewport, with every patch line. The hold keeps those frames to viewport repaints, but every key typed during the turn replayed the whole transcript (ESC[3J and a full rewrite), and the next streamed line made the same rows stale again.
- On the r22 harness at 80x40, with a key press every 25 streamed frames, one 137-line patch print wrote 26, 26 and 25 full replays (20.7, 59.7 and 112.9 MB) at 5,000, 15,000 and 30,000 lines of history. It now writes no replay and 1.07, 1.07 and 1.06 MB, what the same print writes when nobody types. After the next turn's Enter (the catch-up), xterm.js's whole buffer, screen and scrollback (5,121, 15,193 and 30,126 rows), is identical to the old code's. Replayed in Ghostty 1.4.0, kitty and Terminal.app at 30,000 lines (rounds interleaved; medians of 12, 12 and 2 rounds per side), the terminal's CPU time fell 57%, 63% and 72% and its CPU energy 90%, 93% and 97%. Its GPU time rose 11% and 10% in Ghostty and kitty and 2% in Terminal.app, because the terminal now draws the streamed frames it coalesced while parsing each 4.47 MB replay (10% and 7% more GPU submissions); GPU time per submission moved -1% and +3%, and every frame senpi sends is byte-identical or smaller.
- A change to rows the transcript had settled, such as Ctrl+O expanding a finished card above the viewport, is still caught up at the next key of the turn. Rows still streaming are caught up at the first key after the turn, which already caught up every held frame of a turn nobody typed in.

### Why an extension could not handle it

- The catch-up decision, the held repaint and the key routing that triggers the replay are private to `TuiBase`.

### Expected merge conflict zones

- LOW: the `#scrollbackStale` declaration, the key-press condition in `handleInput`, the classification at the end of `renderHeldRepaint`, the deferred catch-up in `doRender`, and the `setScrollbackReplayHold` doc comment.

## 2026-12-15 - Animation tickers share one clock and land in one frame per tick (senpi#8713)

### What changed

- `packages/tui/src/ticker-clock.ts` (new): `TickerClock` and the module's `tickerClock`. `every(periodMs, step, phaseMs = 0)` starts a ticker that steps once per period on its own phase: the first step is one period away, or the rest of the period when `phaseMs` says how far into its period the ticker's content already is. A step runs at the first tick of a 32 ms grid (`TICKER_GRID_MS`, the working-row shimmer's frame) at or after its due time, and every step due by a tick runs in that tick's one timer callback, so the render requests the steps make coalesce into one frame. The grid starts at the first due step of the ticker that starts an idle clock. The clock holds one unref'd timeout for the next tick with a step due, re-arms it on every start and stop, and clears it while no ticker runs. A step that a blocked event loop left a whole period behind is skipped, as an interval timer does, instead of replayed in a burst. A ticker faster than the grid keeps an interval timer of its own.
- `packages/tui/src/components/loader.ts`: `Loader` runs its indicator frames and its message animation on `tickerClock` (`indicatorTicker`, `messageTicker`) instead of two `setInterval`s. The message animation registers first, so the working row's shimmer sets the grid when it starts an idle clock.
- `packages/tui/src/index.ts`: exports `TICKER_GRID_MS`, `Ticker` and `tickerClock`.
- `scripts/realm-census.json`: classifies `packages/tui/src/ticker-clock.ts#tickerClock` as per-copy-safe and `packages/coding-agent/src/modes/interactive/interactive-mode.ts#DEFAULT_WORKING_STATUS_MESSAGE_ANIMATION_INTERVAL_MS` as a constant.

### Why

- Every animation asked for a render on its own phase: the working-row shimmer (32 ms), the hook-status row (32 ms), one 80 ms spinner per running tool card, 65 ms todo strikes, the 100 ms eval row and the 600 ms working dots. The 16 ms render throttle caps the total but merges nothing, and a terminal presents once per frame however little the frame changes (round-3 fact A).
- Fake timers, a real TUI, one row per ticker that changes on each step, 30.016 s: the shimmer, the hook row and three spinners write 1,875 frames on their own intervals (62.5/s) and 938 on the clock (31.25/s, -50%); the shimmer and three spinners 1,687 against 938 (-44%); three spinners alone 1,124 against 936 (-17%). Each ticker took the same number of steps in both runs.
- No ticker changes its rate: at the grid tick that closes a 1 s, 5 s or 30 s window, each of eight tickers (32, 32, 65, 100, 600 and three 80 ms periods, on scattered phases) has taken exactly the steps of its own interval timer, and every step ran 0-31 ms after its due time (`test/ticker-clock.test.ts`). Waking the clock at each due time instead of on the grid fails seven of its eleven tests, among them 313 frames where one per tick is 157.
- In the real interactive mode, three running tool cards write 22% fewer frames: see the `packages/coding-agent/src/modes/interactive/changes.md` entry of the same date.

### Why an extension could not handle it

- The timers live inside `Loader` and the interactive and eval components; no extension sees or schedules them.

### Expected merge conflict zones

- LOW: the ticker fields, `stop` and `restartAnimation` of `Loader`; one export line after `terminal-text.ts` in `index.ts`.

## 2026-12-15 - A frame copies and compares the kept transcript fewer times (senpi#8713)

### What changed

- `packages/tui/src/tui.ts`:
  - `TuiBase` reads `PI_DEBUG_REDRAW` and `PI_TUI_DEBUG` once, at construction (`debugRedraw`, `debugFrames`), instead of on every frame.
  - `collectKittyImageIds()` scans the committed frame only when it holds an image line (`previousLinesHaveImage()`, which normalization already measured). A Kitty image id needs the `\x1b_G` prefix that `isImageLine` matches, so a frame without an image line holds no id. For the same reason `changedRangeNeedsKittyImageExpansion` no longer parses ids on lines `isImageLine` rejected.
  - `Container.render` collects its children through the new protected `renderLineChunks(width, row, chunks, withoutSources)` and joins them as before. The mouse layout `handleMouse` reads is rebuilt only from the first child whose rows moved, so a frame that moves no child allocates nothing for it.
  - The main-screen frame (`TuiBase.doRender`, when the root renders with `Container.prototype.render`) joins the root's chunks with `concatLines`, which carries no line sources: nothing reads them from that frame (normalized frames have none and `previousRawLines` is private). With `withoutSources` a child that renders as a plain `Container` adds its own chunks instead of a joined copy of them. `Container.render` and every other caller keep `joinLineArrays` and the nested joins exactly as they were.
  - `publishStableRows(output, lines, start)` lets a container state, during a main-screen frame, that `output[start + i]` is `lines[i]`, where `lines` is an array it never changes. When the published `output` is one of the root's chunks and the held frame placed the same `lines` at the same frame row, `applyViewportLineResets` and `applyResizedLineResets` do not compare those rows. A frame with overlays, or whose cursor marker row lies inside them, publishes nothing.
  - `renderViewportInsertScroll` and the deleted-lines path pass the unchanged prefix to `setPreviousLines`, so the frame-line byte total re-sums only the changed tail there too.
- `packages/tui/src/index.ts`: exports `publishStableRows`.

### Why

- A streaming main-screen frame passed over the whole kept transcript several times. Measured per pass over 20,000 lines on Bun 1.4.5: the Kitty id scan 217 µs, each line-source copy 52-62 µs (four per frame: the transcript's join, the history marker's shift, the document container's join and the root's join), the marker spread 44 µs, the byte total 27 µs, the row comparison 17 µs and each concat 11 µs.
- Old against new on Bun 1.4.5, the interactive mode's main-screen tree (document [header, loaded resources, transcript behind an exploration-style passthrough], pending, status, editor, footer) with a streaming Markdown message, the history marker shown, 33 interleaved rounds of 60 frames, medians of `renderNow()`:
  - 5,029 frame lines: 102.7 µs to 38.0 µs per frame (-63.0%), p95 274.3 to 172.8 µs. New was faster in 33 of 33 rounds.
  - 20,030 frame lines: 298.4 µs to 119.9 µs per frame (-59.8%), p95 781.5 to 292.8 µs. New was faster in 33 of 33 rounds.
  - Both sides wrote the same bytes (1,443,336 and 4,004,261).
- Output is unchanged. A differential harness rendered one scripted session through a snapshot of the old tree and the changed one in lockstep: 9 configurations of 300 steps (main screen 120x40 to 80x24 to 120x40, a history window with the marker, hardware cursor, Kitty images, multiplexer, scrollback hold, fullscreen twice with wheel, `scrollBy`, clicks and a drag selection, and a main-screen to fullscreen to main-screen switch). After every step the terminal bytes, each TUI's frame-line byte total (also against a recount), the held Kitty image ids, every mouse dispatch result and every copied selection were equal. One deliberate break of each change failed it; the construction-time env read is held by `test/tui-render.test.ts` instead.

### Why an extension could not handle it

- The passes run inside `TuiBase.doRender`, `Container.render` and the frame commit. No extension hook sees how a frame is assembled or compared.

### Expected merge conflict zones

- MEDIUM: `Container.render` (now `renderLineChunks`), since upstream owns the base container.
- LOW: `concatLines` after `joinLineArrays`; the `renderFrame` fields and `publishStableRows`/`publishedStableRows` after `claimFrameRow`; the `#frameStableRows`/`#heldStableRows` and `debugRedraw`/`debugFrames` fields; `setPreviousLines`/`dropPreviousLines`; the compare loops in `applyViewportLineResets` and `applyResizedLineResets`; `repeatedRawRows` and `collectKittyImageIds` with its call sites; the `renderViewportInsertScroll` signature; the root render block, `logRedraw` and the `PI_TUI_DEBUG` check in `doRender`; one export line in `index.ts`.

## 2026-12-15 - The growing Markdown block reuses its finished lines (senpi#8713)

### What changed

- `packages/tui/src/components/markdown.ts`: each `Markdown` instance keeps the last block of its previous render as a map from every line the wrap takes on its own (a rendered row, or one line of a row that holds line breaks, prefixed with the ANSI codes still active before it) to that line's finished lines: wrapped to the content width, given margins, and padded or given the background to the full width. The next render reuses an entry when the line is equal and so is the key of every other input a finished line depends on: width, content width, `paddingX`, the theme object's identity and the background function's identity. The map holds the lines of one render and the next render replaces it. Source-collecting renders bypass it, and image rows pass through unchanged as before. `invalidate()` drops the map, because a theme switch keeps a background function and changes its color. `setText()` keeps it. `renderBlock` finishes lines through one `finish` helper on both paths; the source-mapped two-pass path is otherwise unchanged.
- `packages/tui/src/utils.ts`: the new `splitLinesWithAnsi(text)` returns the lines of a text as `wrapTextWithAnsi` wraps them, each after the first prefixed with the ANSI codes still active before it. `wrapTextWithAnsi` itself is unchanged.

### Why

- The block cache never holds the last block, which is the block a stream grows, so every reveal step wrapped, margined and padded each of its lines again. The bench answer is one paragraph of 90 soft-broken lines, which renders as a single row with line breaks. The reuse therefore works per line of a row; keying whole rows would never hit on that answer.
- Old against new on Bun 1.4.5: one component revealed with `setText(prefix, true)` and `render(120)`, 33 interleaved rounds per side, medians, with equal output asserted for every step.
  - The 90-line answer (6,858 code points, 330 steps): 14.88 ms to 11.83 ms per reveal (-20.5%, 45.1 to 35.8 µs per step, CPU 15.55 to 12.30 ms). New was faster in 33 of 33 rounds.
  - A heavy answer with a list, a table, a quote and a 150-line fence (9,800 code points, 500 steps): 77.86 ms to 65.96 ms (-15.3%, 155.7 to 131.9 µs per step, CPU 83.61 to 71.01 ms). New was faster in 32 of 33 rounds.
- Routing `wrapTextWithAnsi` through a shared per-line callback made it 24% slower on single-line rows, so the splitter is a separate function and `wrapTextWithAnsi` stays as it was (measured within noise: -2.3% on single-line rows, +1.1% on multi-line texts). `test/wrap-ansi.test.ts` checks that wrapping each split line on its own concatenates to the whole wrap.
- A finished line is a pure function of the line and the keyed inputs, so output is unchanged.
  - A scratch run of HEAD against the change found no differing line over 298,905 warm frames: five setups including a background and highlighted code, widths 20, 80 and 120, stream and plain states, widths rotating every five frames, background functions swapped, invalidations, and hyperlinks on and off.
  - `test/markdown-block-cache.test.ts` streams a soft-broken styled paragraph, mixed blocks and fences, on a background and with hyperlinks, exactly as fresh renders, and settles each one in the warm component.
  - Another test changes the width, the background function and a theme behind the same function on one live component. It fails when the background identity leaves the key or when `invalidate` keeps the map.

### Why an extension could not handle it

- The reuse sits inside the block loop of `Markdown.render` and in the wrap's line split. No extension hook sees a block's rows or their finished lines.

### Expected merge conflict zones

- LOW: `setText` and `invalidate`; the `rowsKey` lines before the block loop and the `renderBlock` call in `Markdown.render`; `renderBlock` itself (the new reuse path and the shared `finish` helper); and the new `splitLinesWithAnsi` before `wrapTextWithAnsi` in `utils.ts`.

## 2026-12-15 - A key id is parsed once (senpi#8713)

### What changed

- `packages/tui/src/keys.ts`: `matchesKey` reads the parsed form of its key id (the lower-cased last segment and the folded modifier bits) from a module-level map keyed by the key id string, filled on first use; `parseKeyId` returns the folded modifier itself. The map is cleared when it reaches 1,024 entries, which only a caller that keeps inventing key ids reaches.
- `packages/tui/src/keys.ts`: `parseKittySequence` and `parseModifyOtherKeysSequence` keep their last data string and its result and return the result while the data repeats; the original bodies are now `parseKittySequenceUncached` and `parseModifyOtherKeysSequenceUncached`. Both memos start at the empty string, which parses to null.

### Why

- Every binding check parsed the key id again (lower-casing, a split, four `includes` and a new object) and the input again (four Kitty regexes, the modifyOtherKeys regex). `KeybindingsManager.matches` calls `matchesKey` once per bound key, the editor's input handler has 33 `kb.matches` call sites, and the bench harness types 12 key events per probe.
- Microbench, old and new in one process, 33 interleaved rounds alternating which side runs first, app bindings (TUI defaults plus the coding-agent darwin defaults: 91 bindings, 109 key ids), median ns per call: Bun 1.4.5 `matchesKey` 56.3 -> 23.4 on the bench probe inputs (zq0001 then six DEL) and 82.9 -> 24.8 on mixed escape-sequence inputs; `KeybindingsManager.matches` 73.6 -> 34.9 and 104.2 -> 38.1. Node 26.15 `matchesKey` 141.3 -> 26.0 and 152.3 -> 28.7; `KeybindingsManager.matches` 179.9 -> 36.9 and 191.7 -> 40.2. New was faster in 33 of 33 rounds in every case, with the same hit counts. One sweep of all 91 bindings costs 3.5-6.0 us less per key event in Bun at steady state.
- Both parses are pure functions of their string, so every result is unchanged. `_lastEventType`, the Kitty parser's only side effect, ends each call with the value a fresh parse would leave: a repeat means the previous parse saw the same data and wrote the same value. `test/keys.test.ts` compares `matchesKey` with a frozen copy of the pre-memo matcher (`test/keys-parity.ts`) over 813,120 key id and input pairs: 2,640 key ids, which include every key id used in `packages/tui/src` and in the coding-agent defaults, times 308 raw inputs (text, control bytes, legacy Alt and navigation sequences, Kitty CSI-u with alternate keys, lock bits and event types, modifyOtherKeys, bracketed paste). It runs both call orders (the data repeating as within one key event, and new data on every call), with the Kitty protocol off and on, plus raw backspace bytes in a local Windows Terminal. A key-id memo keyed by the last segment, or a data memo that compares only lengths, fails it.

### Why an extension could not handle it

- Both parses are private steps of `matchesKey`; extensions and `KeybindingsManager` see only its boolean result.

### Expected merge conflict zones

- LOW: `parseKeyId` and the first lines of `matchesKey` (the parsed key id and modifier), the `ParsedKeyId`, `parsedKeyIds` and `getParsedKeyId` block after `parseKeyId`, and the memo wrappers in front of `parseKittySequenceUncached` and `parseModifyOtherKeysSequenceUncached`.

## 2026-12-15 - The window title rides the next frame (senpi#8713)

### What changed

- `packages/tui/src/tui.ts`: `TuiBase.setTitle(title)` keeps the latest title pending and requests a render; a title equal to the one this TUI last wrote is dropped. The render writes the pending title inside its frame's synchronized update (`finishFrame` and the cursor-only frame of `positionHardwareCursor` add it before `FRAME_END`), or on its own through `Terminal.setTitle` when the render writes no frame. Every scheduler path (`renderNow`, the forced `requestRender`, `scheduleRender`, `commitExpeditedRender`) renders through `#render`. `stop()` writes a pending title before any of its own writes and forgets the last title, so the next one is written even if it repeats; a stopped TUI writes titles at once.
- `packages/tui/src/tui-alt-screen.ts`: a written alt-screen frame carries the pending title before `END_SYNCHRONIZED_OUTPUT`.
- `packages/tui/src/terminal.ts`: `terminalTitleSequence(title)` holds the OSC 0 encoding (control characters stripped) that `ProcessTerminal.setTitle` and the frame writers share.

### Why

- Interactive mode sets the title on every tool start, end and progress label, every hook stage and every async-widget tick, and each call wrote OSC 0 at once, outside synchronized output: 81 writes per normal bench round and 313-314 per heavy round, 78 and 310 of them replaced within 16 ms. Ghostty presents once per display refresh that saw a batch outside a synchronized update, and every title is a message to its app thread.
- Replaying the 11 recorded rounds (loop-9 baseline and candidate, m33 smoke) through the new path, with one render per recorded frame plus the render a pending title requests: OSC 0 writes fall from 81 to 4-8 per normal round and from 313-314 to 4-18 per heavy round (dropping repeats alone: 69-71 and 268). Titles written outside a frame fall to 0-3 and 0-10. At every recorded frame boundary the terminal shows the title it showed before, and each round ends on the same title.
- Grid bytes are unchanged: a frame that carries a title equals the frame without it plus the OSC 0 (`test/terminal-title-frame.test.ts`).

### Why an extension could not handle it

- Frames are assembled inside the renderer; no extension can put bytes into a frame's synchronized update or knows when the next render runs.

### Expected merge conflict zones

- MEDIUM: the head of `stop()`, `renderNow`, `requestRender`, `scheduleRender`, `commitExpeditedRender`, `finishFrame` and `positionHardwareCursor` in `tui.ts`; the frame write at the end of `TuiAltScreen.doRender`.
- LOW: the `#title`/`#pendingTitle` fields and the `setTitle`/`takePendingTitle`/`#writePendingTitle`/`#render` block after `renderNow` in `tui.ts`; `terminalTitleSequence` above the `Terminal` interface and `ProcessTerminal.setTitle` in `terminal.ts`.

## 2026-12-15 - Stream states stay out of the shared Markdown caches (senpi#8713)

### What changed

- `packages/tui/src/components/markdown.ts`: `Markdown.setText` takes an optional `streaming` flag that marks the text as a stream state, one a longer text replaces next. A render of a stream state computes no content keys, neither looks up nor stores the render and parse caches, and highlights the code block the text ends with (reached through the last list item and blockquotes, the block whose partial closing fence is trimmed) without the highlight cache. Blocks before the last still use the block cache, and closed fences the highlight cache. Without the flag nothing changes. `trimPartialClosingFences` finds its code block through the new `trailingCodeBlock` helper.

### Why

- A stream renders a longer prefix on every reveal step, and each step stored its content key, its token tree, its whole rendered message and, inside a growing fence, the highlight of the code so far, under keys no later render can hit. Replaying the bench answers through the real assistant component (old against new, Bun 1.4.5, medians of 5 fresh processes): the 90-line answer (6,858 characters, 330 steps) left 12.96 MiB in the cache ledger and 4.75 MiB of heap that clearing the caches frees, and the 32,258-character answer (550 steps) left 24.81 MiB and 10.63 MiB. With the flag the ledger holds 0.11 MiB and 0.52 MiB after the settle, the settled message alone. Heap after the round is 4.97 MiB and 10.73 MiB lower, footprint 3.86 MiB and 2.23 MiB, and CPU per reveal step 6.9% and 10.6% (medians of 7 processes, each over 5 consecutive rounds).
- The block cache is still a hit source while streaming: replaying a 49-line answer with fences, lists and a table, it served 2,645 block renders in both arms, while highlight stores fell from 106 to the 4 closed fences. The settled render no longer finds the last stream state in the render cache and renders once more: 0.16 ms and 0.60 ms for the two bench answers.
- These caches memoize pure functions, so output is unchanged: `test/markdown-block-cache.test.ts` renders every prefix of five documents as stream states, and then the settled message, exactly as fresh renders with every cache cleared at widths 20, 80 and 120 (fences at the top level, in list items and blockquotes, tables, lists, links, CJK, and a link definition that turns the block cache off), and checks the ledger.

### Why an extension could not handle it

- The caches are module state of the Markdown renderer; no extension hook sees a render or its cache stores.

### Expected merge conflict zones

- LOW: `setText`, the render-key, parse-key and final render-cache lines of `Markdown.render`, `highlightCodeBlock` and `renderCodeBlock`, and `trimPartialClosingFences` with the new `trailingCodeBlock` before it.

## 2026-12-15 - A frame writes only what changes the terminal (senpi#8713)

### What changed

- `packages/tui/src/tui.ts`: the main-screen cursor sequence remembers the column it parked the hardware cursor in and skips the column move when the cursor is already there, so a frame in which no row changed and the cursor row, column and visibility match writes nothing. The column is forgotten after every frame that wrote rows, on resize, `start`, `stop` and forced renders.
- `packages/tui/src/tui.ts`: the differential row loop passes over rows inside the changed range that equal the frame this TUI painted, with one cursor-down move instead of a rewrite. Only rows on screen qualify, never the last row of the range, and never while an image, a restored frame (`#paintedLines` identity) or a Termux height change is involved.
- `packages/tui/src/tui.ts`: in the differential loop, its shrink rows and `renderViewportInsertScroll`, a row clear writes the segment reset only while the terminal state is not known to be the default (frame start, after an image line). A row written from the default state drops the parts of its trailing segment reset that cannot change that state (`rowFromDefaultState`, `leavesDefaultState`): printable text and SGR open no hyperlink, and a row with no SGR or ending in SGR 0 leaves the pen default.
- `packages/tui/src/tui-alt-screen.ts`: a frame remembers the cursor position and visibility it left and writes the cursor move and `?25h`/`?25l` only when rows were written or they changed; a frame with nothing to write writes no synchronized block. Rows after the first written row of a frame drop the no-op part of their trailing reset.

### Why

- Ghostty 1.4.0 and kitty 0.51.1 present every synchronized update, even an empty one. 3-6% of a bench round's frames were cursor-only no-ops (`ESC[?2026h ESC[?7l ESC[3G ESC[?7h ESC[?2026l` in regular mode, `ESC[?2026h ESC[37;3H ESC[?25l ESC[?2026l` in fullscreen). Replaying the loop-9 recordings through the old and new renderer drops exactly those frames: modeled Ghostty presents -3.4% to -6.9%, kitty -3.4% to -7.1%.
- Rewritten unchanged rows and duplicate resets only cost the terminal parse work: replayed round bytes -26% to -34% in regular mode and -9% to -10% in fullscreen.
- Cells (text, width, colors, attributes, hyperlinks), wrap flags, scrollback, cursor position and visibility, pen and parser state stay identical after every frame in an old/new differential replay through @xterm/headless (`test/frame-write-equivalence.test.ts` keeps the contract against a from-scratch paint).

### Why an extension could not handle it

- Frame bytes are assembled inside the renderer's `doRender` paths; no extension hook sees or shapes them.

### Expected merge conflict zones

- MEDIUM: the changed-row loop and shrink loop at the end of `TuiBase.doRender`, the row loops of `renderViewportInsertScroll`, `buildHardwareCursorSequence` and `finishFrame` in `tui.ts`; the row loop and cursor tail of `TuiAltScreen.doRender`.
- LOW: the helpers after `SEGMENT_RESET`, the `#paintedLines` and `#hardwareCursorCol` fields and their resets in `start`, `stop`, `resetForcedRenderState` and `setPreviousLines` in `tui.ts`; the `#cursorPosition`/`#cursorVisible` fields and `resetRenderState` in `tui-alt-screen.ts`.

## 2026-12-15 - An explicit history size may reach 1,000,000 lines, and the frame byte total re-sums only changed tails (senpi#8713)

### What changed

- `packages/tui/src/tui.ts`: an explicit `PI_TUI_HISTORY_LINES` may ask for up to 1,000,000 lines of main-screen history (`MAX_EXPLICIT_HISTORY_LINES`) instead of at most 5,000. A tmux `history-limit` is capped at `MAX_HISTORY_LINES` (5,000), now exported, when it is read; `mainScreenHistoryLines` returns the explicit, tmux or default (2,000) size, but never less than two screens up to 5,000.
- `packages/tui/src/tui.ts`: `setPreviousLines` takes the length of the prefix that equals the held frame and, when that is cheaper than a full rescan, re-sums the frame-line byte total over the old and new tails only. The differential render passes the smaller of its first changed line and the normalized frame's first changed raw line.
- `packages/tui/src/index.ts`: exports `MAX_HISTORY_LINES`.

### Why

- A user who set `PI_TUI_HISTORY_LINES` to keep a long session in the terminal's scrollback got at most 5,000 lines. With a history that long, re-summing the byte total over every held line was a pass over the whole history on every frame, although a streaming frame changes only its tail.

### Why an extension could not handle it

- History sizing and the held frame are internals of the renderer.

### Expected merge conflict zones

- LOW: the history constants, `readTerminalScrollbackLines` and `mainScreenHistoryLines`; `setPreviousLines` and the `unchangedPrefix` computation in `doRender`; one export line in `index.ts`.

## 2026-12-15 - Lexing, mention ranges and nested stacks skip work that cannot change a frame (senpi#8713)

### What changed

- `packages/tui/src/components/markdown.ts`: the new `lexMarkdownTokens(text, options)` lexes as `Markdown` renders and turns the setext-heading rule off for a lex whose text has no line ending in `=` or `-` before trailing whitespace (`SETEXT_UNDERLINE_CANDIDATE`). `MarkdownTokenizer`, which replaces `StrictStrikethroughTokenizer`, reads that flag from the options of the lex in progress; `setextPrefilter: false` keeps the rule for every text.
- `packages/tui/src/autocomplete.ts`: `CombinedAutocompleteProvider` copies the command list it is given and keeps the skill-name set built from it until the list is replaced, instead of building the set on every `getMentionRanges` call.
- `packages/tui/src/layout.ts`: while `renderLayoutFrame` runs, the new `layoutFrameLines(component, width)` returns the lines that layout pass already rendered for the component at that width.
- `packages/tui/src/components/v-stack.ts`: `VStack.render` takes a child's lines from `layoutFrameLines` when the layout pass already rendered that child, and renders it otherwise.
- `scripts/realm-census.json`: classifies `layout.ts#activeFrame`.

### Why

- Marked tries its multi-line setext-heading rule at the start of every block, but every setext underline is a line ending in `=` or `-` at any nesting depth, so a text without one cannot hold a setext heading; `packages/tui/test/markdown-setext-prefilter.test.ts` compares the prefiltered lex with the unfiltered one. The editor asks for mention ranges on every render. A stack inside a scroll view or measured for its intrinsic size rendered its children a second time in the same layout pass, although the frame paints the renders layout made, in the order it made them.

### Why an extension could not handle it

- These are steps inside the Markdown lexer setup, the editor's autocomplete provider and the layout pass.

### Expected merge conflict zones

- LOW: the tokenizer class and `markdownParser.setOptions`, `lexMarkdownTokens` and the lex call in `Markdown.render`; the constructor and `getMentionRanges` of `CombinedAutocompleteProvider`; `layoutFrameLines` and the body of `renderLayoutFrame`; the child render in `VStack.render`.

## 2026-12-15 - Text that cannot join a neighbour is iterated without the ICU segmenter (senpi#8713)

### What changed

- `packages/tui/src/utils.ts`: `graphemeSegments(text)`, now exported, iterates printable-ASCII text, and text without a code point that can share a cluster with a neighbour (`GRAPHEME_JOINING_REGEX`), as a string of code points; other text still goes through the shared `Intl.Segmenter`. `visibleWidth`, `truncateToWidth`, `sliceWithWidth`, `extractSegments`, `getGraphemeCellRange`, `getOsc8LinkAtColumn`, the long-word breaker and the fragment truncation iterate through it.
- `packages/tui/src/index.ts`: exports `graphemeSegments`.

### Why

- `Intl.Segmenter` clones an ICU break iterator, about 1.5 KB of system malloc whose pages stay dirty after a collection frees it, for every `segment()` call and again for every iteration of the result, and width measurement, truncation and wrapping segment every text run they handle. In text without a joining code point every code point is its own cluster, so the clusters are the same. The regex matches each joining class of UAX #29 (GB3-GB13) through a property JavaScript exposes, and sends private-use and unassigned code points and lone surrogates to the segmenter. `packages/tui/test/grapheme-segments.test.ts` compares the clusters with the segmenter's for each joining class and replays width, truncation, slicing and wrapping against the segmenter-only implementation.

### Why an extension could not handle it

- Width measurement and wrapping are TUI utilities that every component calls.

### Expected merge conflict zones

- LOW: `GRAPHEME_JOINING_REGEX` and `graphemeSegments` after `getWordSegmenter`, the segmenter loops it replaced in `utils.ts`, and one export line in `index.ts`.

## 2026-12-15 - Markdown caches each finished block (senpi#8713)

### What changed

- `packages/tui/src/components/markdown.ts`: a render stores the finished lines (rendered, wrapped, given margins and padded) of every block but the last in the new shared `blockRenderCache` (2,048 entries, 8 MiB) and reuses them in later renders. The key holds every render parameter a block's lines depend on (width, content width, `paddingX`, code block indent, option flags, theme, default text style, image and hyperlink capabilities), the block's type, the next block's type and the block's raw source. No block is cached for a source-collecting render, a text of one block, a text that defines a link reference (definitions resolve in every block) or a text in which an inline tag left Marked's link or raw-block lexer state on (`blockKeyPrefix`, `holdsLexerStateTag`). The per-block steps move into `renderBlock`, and `clearRenderCache` clears the new cache.
- `scripts/realm-census.json`: classifies `markdown.ts#blockRenderCache`.

### Why

- A streamed message renders again on every reveal step, and each render rebuilt every block although only the last one grows. Outside those exceptions a block's lines are a pure function of the key, so output is unchanged: `packages/tui/test/markdown-block-cache.test.ts` streams every prefix of mixed documents exactly as fresh renders.

### Why an extension could not handle it

- The cache sits inside the block loop of `Markdown.render`.

### Expected merge conflict zones

- LOW: the cache declarations and `blockKeyPrefix` with its helpers before `clearRenderCache`; the render key, the block loop and the new `renderBlock` in `Markdown.render`.

## 2026-12-15 - Editor undo snapshots are copied by their own shape (senpi#8713)

### What changed

- `packages/tui/src/undo-stack.ts`: `UndoStack` takes an optional `clone` for its snapshots, which must share no mutable state with its input; the default is still `structuredClone`.
- `packages/tui/src/components/editor.ts`: the editor's undo stack copies an `EditorSnapshot` with `cloneEditorSnapshot`, which copies the lines, the paste and marker maps and the image id list, all holding only primitives, and still deep-clones the owner's attachment payload with `structuredClone`.

### Why

- Every undoable edit pushes a snapshot, and `structuredClone` ran the structured-clone algorithm over the whole snapshot, every line of the buffer included. The copy equals `structuredClone` for this shape; `packages/tui/test/editor-image-marker.test.ts` checks that an undo still hands back the attachment payloads captured by the undone edit after the owner mutated them in place.

### Why an extension could not handle it

- The undo stack is internal to the editor component.

### Expected merge conflict zones

- LOW: the `UndoStack` constructor and `push`; `cloneEditorSnapshot` after `EditorSnapshot` and the `undoStack` field in `editor.ts`.

## 2026-12-14 - Bound render caches by bytes under one shared budget (senpi#8633)

### What changed

- `packages/tui/src/bounded-cache.ts` adds `BoundedCache`, an LRU bounded by entry count and bytes, and `CacheBudget`, an account against one process-wide ledger published at `Symbol.for("senpi.tui.cache-totals")`. The default budget is 64 MiB (`SENPI_TUI_CACHE_BUDGET_MB`); bytes are 2 per UTF-16 code unit plus 64 per entry.
- `packages/tui/src/components/markdown.ts` moves its render, parse, source, content-key and highlight caches onto `BoundedCache` with explicit entry and byte caps. Keys and hit checks are unchanged.
- `packages/tui/src/utils.ts` rotates the width cache generations at 2048 entries or 1 MiB, charges the shared ledger, and measures strings longer than 4096 code units without storing them.
- `packages/tui/src/index.ts` exports `BoundedCache`, `CacheBudget` and `boundedCacheTotals`.
- `packages/tui/src/layout.ts` renders a scroll view's content at frame row 0 so a container inside it learns its own row; `packages/tui/src/tui-alt-screen.ts` adds `contentRowsInUse()` (search and selection rows) for retention decisions.

### Why

Count-bounded caches kept whole sources and rendered output per entry with no byte limit, so long transcripts held tens of MiB of strings no frame would read again.

### Why an extension could not handle it

The caches are module state of the renderer and its width measurement.

### Expected merge conflict zones

Markdown cache declarations, the width cache in `utils.ts`, the `index.ts` export list, scroll view rendering in `layout.ts`.

## 2026-12-08 - Enter after a key-by-key typed message submits it (senpi#5249)

### What changed

- `packages/tui/src/components/editor.ts`: a typing-driven autocomplete refresh that returns an empty-prefix listing while the cursor sits after whitespace outside a slash command closes the list, and Enter on a typing-opened (`regular`) list with the cursor past any token cancels the list and submits.

### Why

- A message typed key by key (a multiplexer "send text", an agent lane reporting back) with an `@`, `#` or `$` token and a trailing space left the list open on the working-directory listing; Enter inserted its first entry and the message stayed unsent.

### Why an extension could not handle it

- Enter handling and the autocomplete list state live inside the editor component; no extension hook sees the key before the list consumes it.

### Expected merge conflict zones

- LOW: the confirm-key guard before the autocomplete block in `handleInput`, the empty-result branch of `runAutocompleteRequest`, and the new `isCursorPastAnyToken` helper.

## 2026-12-08 - Shared clipboard transport survives redirection and tmux (senpi#4263)

### What changed

- `packages/tui/src/clipboard.ts`: encode OSC 52 once, wrap for `TMUX`, prefer a per-call controlling tty handle with finally-close, and retain the caller output route when unavailable or on Windows.
- `packages/tui/src/index.ts`: export the shared clipboard transport.
- `packages/tui/src/tui-alt-screen.ts`: use the shared transport for standalone selection copy, preserving the injected clipboard and terminal fallback routes.

### Why

- `packages/tui/src/clipboard.ts`: clipboard escapes must reach the terminal rather than a redirected stdout log.
- `packages/tui/src/index.ts`: the coding-agent and standalone TUI need one transport implementation.
- `packages/tui/src/tui-alt-screen.ts`: the fallback needs the same tmux DCS envelope and tty delivery as the coding-agent.

### Why an extension could not handle it

- `packages/tui/src/clipboard.ts`: terminal I/O and descriptor ownership belong to the TUI package.
- `packages/tui/src/index.ts`: package exports cannot be changed by an extension.
- `packages/tui/src/tui-alt-screen.ts`: the standalone fallback runs without a host-injected clipboard implementation.

### Expected merge conflict zones

- LOW: `packages/tui/src/clipboard.ts`: new clipboard transport.
- LOW: `packages/tui/src/index.ts`: clipboard export.
- LOW: `packages/tui/src/tui-alt-screen.ts`: clipboard import and fallback write.

## 2026-12-07 - Shared direct-WSL boundary for Warp and Windows Terminal (senpi#619)

### What changed

- `packages/tui/src/terminal.ts`: `isWarpWslSession` keeps its Warp marker check and delegates the Linux, SSH/multiplexer and `/run/WSL/<n>_interop` socket checks to a private `isDirectWslInteropSession`; new `isWindowsTerminalWslSession` applies the same boundary to a non-blank `WT_SESSION`.
- `packages/tui/src/index.ts`: exports `isWindowsTerminalWslSession`.

### Why

- Coding-agent needs to recognize Windows Terminal on WSL for empty bracketed image paste without duplicating the interop-socket and remote-session boundaries.

### Why an extension could not handle it

- Terminal-session detection is a renderer-library predicate consumed by the core editor.

### Expected merge conflict zones

- LOW: `isWarpWslSession` in `terminal.ts` and the terminal exports in `index.ts`.

## 2026-11-22 - The catch-up scrollback replay skips ESC[3J on Windows (senpi#3926)

### What changed

- `packages/tui/src/tui.ts`: `renderScrollbackReplay` emits the `ESC[3J` scrollback clear only when `process.platform !== "win32"`, the same guard `fullRender` already applies.

### Why

- On ConPTY `ESC[3J` makes the host re-emit the whole buffer; the key-press catch-up replay after a held turn added that re-emit on top of its own full-history rewrite, contributing to the Windows repaint freeze in senpi#3926.

### Why an extension could not handle it

- The scrollback replay is internal to the TUI render loop; no extension hook sees or filters the bytes it writes.

### Expected merge conflict zones

- LOW: the first lines of `renderScrollbackReplay` in `tui.ts`.

## 2026-11-22 - A held repaint keeps rows that moved up across the viewport top (senpi#3669)

### What changed

- `packages/tui/src/viewport-shift.ts`:
  - New `movedAboveViewport` finds how far the last frame's visible rows moved up across the old viewport top.
  - Re-laid rows are new strings, so each upward offset is scored by the prefix every changed old visible row shares with the new row at that offset.
  - An offset counts only when it scores strictly higher than staying in place.
  - `shiftedBlockMoved` became `shiftedBlockCheck`, which builds one check per frame for every candidate shift.
  - The check has no fixed `2 x height` scan floor. The walk stops at the frame's first changed row, and one Z-array pass over the unchanged rows above the viewport answers the repeated-rows question for every shift.
  - `insertedAboveViewport` takes that first changed row.
- `packages/tui/src/tui.ts`:
  - `renderHeldRepaint()` takes `firstChanged` and starts its rewrite `movedAboveViewport` rows higher when no insertion above was found.
  - In `doRender()`, a held frame whose visible rows moved up takes `renderHeldRepaint()` instead of the visible-row diff.
  - `planViewportInsertScroll` is passed `firstChanged`.
- `packages/tui/src/viewport-insert-scroll.ts`: `planViewportInsertScroll` takes `firstChanged` and asks `shiftedBlockCheck` for its single shift.
- `packages/tui/test/regression-3669-held-relayout-rows.test.ts` (new): every row seen on screen stays in the buffer at each held frame of a table that re-lays out while growing, and an insertion above past identical rows longer than twice the screen height pushes no copies.

### Why

- `packages/tui/src/tui.ts`, `packages/tui/src/viewport-shift.ts`: with the scrollback replay hold on (#2836), a re-layout that shortened rows above the viewport (a wrapped table cell unwrapping) while the table grew below moved the old top row above the viewport.
  - The held frame overwrote that row's screen row, so the row was missing from the scrollback until the catch-up replay.
  - With an unchanged line count, the frame never reached `renderHeldRepaint()`.
- `packages/tui/src/viewport-shift.ts`, `packages/tui/src/viewport-insert-scroll.ts`: the fixed scan floor hid an insertion above when the identical rows above the viewport ran longer than twice the screen height, so each frame pushed extra copies.

### Why an extension could not handle it

- `packages/tui/src/tui.ts`, `packages/tui/src/viewport-shift.ts`, `packages/tui/src/viewport-insert-scroll.ts`: the repaint start row and the rows written into native scrollback are private renderer state (`previousLines`, viewport top, hardware cursor, synchronized frame writes).

### Expected merge conflict zones

- LOW: `packages/tui/src/tui.ts`: the start row and signature of `renderHeldRepaint()`, its two call sites, the new held branch before the visible-row diff in `doRender()`, and the `planViewportInsertScroll` call. `viewport-shift.ts` and `viewport-insert-scroll.ts` are fork-only.

## 2026-11-22 - Split terminal string sequences never reach the prompt as text (senpi#4352)

### What changed

- `packages/tui/src/stdin-buffer.ts`: `StdinBuffer` records the sequence its flush timer released. When the next read continues an APC/DCS/OSC string sequence (a released introducer with a body always continues; a bare introducer or lone ESC continues only on a multi-character read), the bytes up to ST or BEL are dropped, across further reads when needed. Dropping stops at an ESC that does not start ST or at any other control character. A lone ESC held past the escape window is not released as Escape when the read that follows continues a string sequence. 8-bit C1 introducers (U+0090, U+009D, U+009F) and ST (U+009C) are normalised to their 7-bit forms outside bracketed paste; a paste opener split across reads is recognised by joining the partial opener still buffered from the earlier read, so a paste body is never normalised whichever read the opener or closer spans.
- `packages/tui/src/terminal-string-tail.ts` (new): C1 normalisation, the continuation rule, and the tail scanner.

### Why

- A Kitty graphics delete APC echoed back as input inside herdr reached the prompt as `Ga=d,d=I,i=...,q=2`: the timer released `ESC _` as Alt+_ before the body was read, and the body was framed as typed characters.

### Why an extension could not handle it

- Stdin framing happens inside `ProcessTerminal`'s `StdinBuffer`, before any extension or input listener sees the input. Once the body has been split into single characters, a listener cannot tell it from typing.

### Expected merge conflict zones

- MEDIUM: `StdinBuffer.process()` (the C1 normalisation after decoding, the string-tail block after the mouse-fragment discard, the stale-ESC condition) and the flush-timer callback; LOW: `clear()`.

## 2026-11-26 - OSC 7577 Program Resume encoder (senpi#7493)

### What changed

- `packages/tui/src/index.ts` exports `encodeProgramResume`, `isProgramResumeToken` and the `ProgramResumeReport` type from the new fork-only `program-resume.ts`. The encoder builds `OSC 7577 ; pid=…:time=…:(argv=<b64,…>[:cwd=<b64>] | clear=1):mac=<sha256(body + ":" + token)> ST` per revision 0.5, and returns `undefined` for a malformed token or a command the terminal would reject (empty, a program starting with `-`, a relative program path, control characters, a relative cwd, more than 64 elements, or a sequence over 2048 bytes).

### Why

- The TUI package already owns the other terminal OSC encoders (title, OSC 9;4 progress, OSC 7501 program status).

### Why an extension could not handle it

- It is a renderer-library export consumed by interactive mode.

### Expected merge conflict zones

- LOW: one export line next to the `program-status.ts` export.

## 2026-11-03 - Copy original Markdown from fullscreen drag selections (senpi#5617)

### What changed

- `packages/tui/src/components/markdown.ts` retains parser-derived source ranges beside rendered lines. The new `packages/tui/src/components/markdown-source.ts` records consumed lexer input and maps normalization back to original offsets.
- `packages/tui/src/selection-source.ts` resolves selected graphemes to source intervals and includes syntax only when its contents are selected.
- `packages/tui/src/selection-source.ts` and `packages/tui/src/components/markdown.ts` append row metadata without repeatedly copying the accumulated list/table map, reuse unchanged row metadata during composition, and release the active document on invalidation.
- `packages/tui/src/source-ranges.ts` represents contiguous source text as immutable spans, including repeated ranges for normalized tabs and rendered markers. `packages/tui/src/components/markdown-source.ts` slices those spans instead of retaining an object and array entry for every source character. `packages/tui/src/selection-source.ts` checks selected source intervals for holes without expanding spans into per-character objects.
- `packages/tui/src/components/markdown.ts` keeps ordinary rendering on the original parser and cache path. It records source ownership for each rendered row, then creates detailed provenance only when `packages/tui/src/selection-source.ts` resolves a copied selection. Separate eight-entry source caches bound repeated-copy retention; regenerated output must match the captured rendered frame before its mapping is used.
- `packages/tui/src/utils.ts` reports consumed offsets from the existing ANSI wrapper without changing rendered bytes.
- `packages/tui/src/tui.ts`, `packages/tui/src/components/box.ts`, `packages/tui/src/components/v-stack.ts`, and `packages/tui/src/components/scroll-view.ts` preserve line provenance when composing or caching arrays.
- `packages/tui/src/components/box.ts` includes provenance in cache validity, preserving previously returned frame metadata when new source renders identically.
- `packages/tui/src/components/text.ts`, `packages/tui/src/components/spacer.ts`, `packages/tui/src/components/box.ts`, and `packages/tui/src/components/v-stack.ts` identify generated vertical padding separately from unmapped plain-text rows, so mixed selections retain hard blank lines.
- `packages/tui/src/components/markdown-source.ts` and `packages/tui/src/components/markdown.ts` map autolinks from their original labels and preserve TeX source, treating converted formulas as a single selectable source span.
- `packages/tui/src/components/markdown.ts` maps every rendered horizontal-rule glyph to the authored rule without trailing block separators. A visible reference-link URL suffix selects that link's own source span, excluding its remote definition and surrounding prose; label interiors keep their original partial-selection behavior.
- `packages/tui/src/selection-source.ts` and `packages/tui/src/tui-alt-screen.ts` distinguish changed display transforms, which copy the rendered selection, from invalid source intervals, which leave the clipboard intact.
- `packages/tui/src/index.ts` exports `copyLineSources` for consumer components that copy rendered arrays.

### Why

- `packages/tui/src/components/markdown.ts` and `packages/tui/src/utils.ts`: rendered strings discard emphasis, source markers, original separators and wrapping boundaries.
- `packages/tui/src/tui.ts`, `packages/tui/src/components/box.ts`, `packages/tui/src/components/v-stack.ts`, and `packages/tui/src/components/scroll-view.ts`: composition must retain the selected message's source ownership through copied arrays.
- `packages/tui/src/components/text.ts` and `packages/tui/src/components/spacer.ts`: empty rendered rows alone cannot distinguish selected text from layout padding.
- `packages/tui/src/tui-alt-screen.ts`: clipboard extraction must use the selected source interval rather than reconstructing Markdown from rendered characters.
- `packages/tui/src/index.ts`: consumer components need the same metadata-preservation helper as built-in components.

### Why an extension could not handle it

- `packages/tui/src/components/markdown.ts` and `packages/tui/src/utils.ts` own token normalization and wrapping before extension clipboard code can observe the result.
- `packages/tui/src/tui.ts`, `packages/tui/src/components/box.ts`, `packages/tui/src/components/v-stack.ts`, and `packages/tui/src/components/scroll-view.ts` compose built-in transcript arrays internally.
- `packages/tui/src/components/text.ts` and `packages/tui/src/components/spacer.ts` create built-in padding before clipboard extraction, without an extension hook that classifies those rows.
- `packages/tui/src/tui-alt-screen.ts` owns selection coordinates and reconstruction; its clipboard callback receives text after those distinctions have been discarded.
- `packages/tui/src/index.ts` must expose the preservation helper for consumer components; an extension cannot add a stable library export.

### Expected merge conflict zones

- `packages/tui/src/components/markdown.ts`: parse/render caches, token rendering, and line wrapping.
- `packages/tui/src/utils.ts`: wrapping and long-word splitting.
- `packages/tui/src/tui.ts`, `packages/tui/src/components/box.ts`, `packages/tui/src/components/v-stack.ts`, `packages/tui/src/components/scroll-view.ts`: line-array composition.
- `packages/tui/src/components/text.ts` and `packages/tui/src/components/spacer.ts`: vertical-padding construction; `packages/tui/src/components/box.ts`: source-aware cache validity.
- `packages/tui/src/tui-alt-screen.ts`: selection extraction; `packages/tui/src/index.ts`: exports.

## 2026-11-05 - Legacy ESC-prefixed Alt chords decode while the Kitty protocol is negotiated (senpi#6058)

### What changed

- `packages/tui/src/keys.ts`: `matchesKey` accepts the legacy alt+printable form (`ESC <key>` for a letter, digit or symbol) whether or not the Kitty protocol is active, and `parseKey`'s two-byte ESC branch returns `alt+<key>` in both modes. The legacy `ctrl+alt` form (`ESC <ctrl char>`), `ESC CR` (shift+enter in Kitty mode) and `ESC B`/`ESC F` (alt+left/right only outside Kitty mode) keep their Kitty-mode behavior.

### Why

- Under ConPTY (WSL in Windows Terminal 1.25+) the Kitty flags reply comes from the outer terminal, while the console host encodes the keys the WSL process reads in legacy form. The decoder marked Kitty active and then rejected every `ESC <key>` Alt chord, so the Windows/WSL defaults Alt+Q, Alt+V and Alt+Z did nothing. A conforming Kitty terminal sends Escape as `CSI 27 u`, so a raw ESC plus a printable key is unambiguous in both modes.

### Why an extension could not handle it

- Key decoding happens in the TUI input layer before any keybinding or extension sees the input.

### Expected merge conflict zones

- LOW: the legacy alt+printable branch of `matchesKey` and the two-byte ESC branch of `parseKey` in `keys.ts`.

## 2026-11-06 - A paste's own trailing CR stays in the paste; the next read's CR submits (senpi#3076)

### What changed

- `packages/tui/src/stdin-buffer.ts`: `consumeUnbracketedBurst` decides from the burst state, not from the byte alone. A trailing CR is a submit only when the burst it ends carries LF or CRLF line breaks; a burst whose own breaks are bare CR — an unbracketed paste from a terminal that converts pasted newlines to CR (xterm, VTE, iTerm2) — is emitted whole, trailing CR included, so its paste is not submitted. The same rule holds one read later: `lastBurstPasteUsesCrLineBreaks` records whether the paste committed just before was CR-only, and a following CR continues that paste instead of becoming Enter. After an LF/CRLF paste the next read's CR is the Enter key that submits the block. The held break is a `HeldLineBreakKind` (`enter` | `paste` | `keystroke`) rather than the former `endsPaste` boolean, and a held "enter" still joins the LF half of a split CRLF pair and is released before any read that does not start with it. LF-only and CRLF-only bursts, keystroke-paced input and the bracketed-paste path are unchanged.

### Why

- Automation that types into the TUI writes its text and then Enter as two reads (`herdr pane send-text`, then `send-keys Enter`). When that CR landed inside the 20 ms burst window the paste detector emitted it as `paste("\r")` and the request stayed in the editor behind a `[paste #N]` marker with nothing submitted (senpi#3076).
- A first attempt treated every trailing CR as Enter, which made an unbracketed CR-only multiline paste submit itself — the exact input the burst detector exists for (review finding on that head). The burst's own line-ending style separates the two cases.

### Why an extension could not handle it

- Stdin framing decides what reaches the editor as a key before any extension sees an input event; a swallowed Enter never becomes an input event an extension could reinterpret.

### Expected merge conflict zones

- `packages/tui/src/stdin-buffer.ts`: `consumeUnbracketedBurst`, the held-line-break block in `process()`, `holdTrailingNewline`/`releaseHeldNewline`, and the `heldNewline*`/`lastBurstPaste*` field declarations.
- `packages/tui/test/stdin-buffer.test.ts`: the `StdinBuffer unbracketed paste bursts` block.
- `packages/tui/test/paste-submit-contract.test.ts`: the whole file.

## 2026-11-03 - Clipboard frames pass through the stdout guard (senpi#5680)

### What changed

- `packages/tui/src/terminal.ts`: pass validated ASCII clipboard text through the captured stdout writer, preserving the original callback and return value without re-encoding the frame.
- `packages/tui/test/external-stdout-guard.test.ts`: cover clipboard delivery, non-UTF8 encodings, rejected non-clipboard-only output, callback completion, backpressure and writer errors.

### Why

- `packages/tui/src/terminal.ts`: the external stdout guard hid clipboard frames while the TUI was running; applying the caller's encoding after validation could also emit different bytes.

### Why an extension could not handle it

- `packages/tui/src/terminal.ts`: ProcessTerminal owns the process-wide stdout guard and its captured raw writer.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts`, inside installExternalStdoutGuard.
- LOW: `packages/tui/test/external-stdout-guard.test.ts`, the guard harness and clipboard cases.

## 2026-11-02 - A Kitty image appended below a full viewport no longer clears the screen and scrollback (senpi#4583)

### What changed

- `packages/tui/src/tui.ts`: the differential render path no longer falls back to `fullRender(true, clearScrollback)` when a Kitty image's reserved rows reach past the viewport bottom. Reserving those rows writes newlines that scroll the terminal exactly as appended text does, and the relative cursor-up back to the image's first row still lands on it after the scroll, so the image is placed in place. The full-redraw fallback remains for an image that starts above the viewport or is taller than the viewport.

### Why

- An append-only update that added an inline image right below an already-full viewport took the fallback every time, because the image's first row sits at the viewport height. That sent `CSI 2 J`, `CSI 3 J` and replayed the whole transcript, erasing native scrollback outside multiplexers and costing a full-transcript write on image-heavy sessions; the reporter linked it to visible blank frames (senpi#4583, reported by copycatcode).

### Why an extension could not handle it

- The renderer's differential path and its fallback decisions are internal to `TuiBase.doRender()`; components only return lines.

### Expected merge conflict zones

- LOW: the Kitty image reservation branch inside the differential render loop of `doRender()` in `tui.ts`.

## 2026-11-03 - Shift+Enter inserts a newline in macOS Terminal.app (code-yeongyu/oh-my-openagent#9796, PR #5647)

### What changed

- `packages/tui/src/terminal.ts`: `normalizeAppleTerminalInput` also rewrites ESC CR (`"\x1b\r"`) to the native Shift+Enter sequence when the session is Apple Terminal and native Shift is pressed; `ProcessTerminal.forwardInputSequence` probes Shift for CR and ESC CR in Apple Terminal and routes both through it. The Windows bare-CR path is unchanged.

### Why

- Terminal.app sends ESC CR for Shift+Return, but the native Shift fallback only handled a bare CR. Legacy key parsing reads ESC CR as `alt+enter`, the macOS default for `app.message.followUp`, so Shift+Enter queued or sent the prompt. Without Shift, ESC CR stays `alt+enter`, so Option-as-Meta Return keeps working.

### Why an extension could not handle it

- Input normalization runs in `ProcessTerminal` before keybinding matching; extensions only see the submitted text.

### Expected merge conflict zones

- LOW: `normalizeAppleTerminalInput` and the constant block near `NATIVE_SHIFT_ENTER_SEQUENCE` in `terminal.ts`; the start of `forwardInputSequence`.

## 2026-11-01 - OSC 7501 Program Status encoder (senpi#5323)

### What changed

- `packages/tui/src/index.ts` exports `encodeProgramStatus` and the `ProgramStatus`, `ProgramStatusState` and `ProgramStatusKind` types from the new fork-only `program-status.ts`. The encoder builds `OSC 7501 ; state=…[:kind=…][:app=…][:msg=<base64>] ST` per revision 0.4 of the proposal: `kind` only with `blocked`, an `app` outside the protocol charset or 32-character limit left out, the message stripped of C0/DEL/C1 controls and bidi or invisible formatting, truncated to 2048 bytes on a UTF-8 boundary, and `undefined` encoded as `state=clear`.

### Why

- Terminals such as herdr-core read a program's state only from OSC 7501, so omo panes there showed as a plain shell. The TUI package already owns the other terminal OSC writes (title, OSC 9;4 progress) and their sanitizing.

### Why an extension could not handle it

- The barrel is the only public import path of the TUI package; the encoder is pure and shared by the coding agent's interactive mode.

### Expected merge conflict zones

- LOW: one export block after `terminal-text.ts` in `packages/tui/src/index.ts`.

## 2026-10-30 - First-class private secret input (senpi#5108)

### What changed

- Covered files: `packages/tui/src/components/input.ts`.
- Add instance-owned masked Input rendering with faithful Unicode/whitespace, control rejection, and complete editing-state disposal.
- Dispose editing state only for secret inputs; ordinary inputs retain their values and callbacks when reusable controls are removed and re-added during container rebuilds.

### Why

- Extension input previously exposed credentials through ordinary dialogs and RPC answer paths.

### Why an extension could not handle it

- Connection authorization, transport publication, host lifecycle and terminal focus are owned by the engine.

### Expected merge conflict zones

- MEDIUM: extension UI contracts, RPC binding/worker dispatch and interactive dialog lifecycle.

## 2026-10-12 - Optional inline emphasis hooks in MarkdownTheme

### What changed

- `packages/tui/src/components/markdown.ts`: `MarkdownTheme` gains optional `strong`, `emphasis`, and `deleted` hooks. Inline `**strong**`, `*em*`, and `~~del~~` tokens use them when present and fall back to `bold`, `italic`, and `strikethrough`. A present hook is also applied inside the surrounding inline style context (heading or `DefaultTextStyle`), so a color it sets wins over that context color; the fallback path renders exactly as before. Headings, blockquotes, table headers, and `DefaultTextStyle` keep using the generic style functions.

### Why

- `packages/tui/src/components/markdown.ts`: themes can color inline emphasis without also recoloring headings and quotes, which wrap their text in the same `bold`/`italic` functions.

### Why an extension could not handle it

- `packages/tui/src/components/markdown.ts`: inline token rendering is owned by the Markdown component.

### Expected merge conflict zones

- `packages/tui/src/components/markdown.ts`: the `MarkdownTheme` interface and the `strong`/`em`/`del` cases in `renderInlineTokens`.

## 2026-10-24 - The VS Code terminal is recognised when TERM_PROGRAM is missing (senpi#2826)

### What changed

- `packages/tui/src/terminal-capabilities.ts`: new exported `isVsCodeTerminal(env)`. It is true for `TERM_PROGRAM=vscode`, or when `TERM_PROGRAM` is empty and `VSCODE_IPC_HOOK_CLI` is set, which VS Code sets in every integrated terminal, local or remote. Terminals started from VS Code inherit the variable, so a terminal that sets its own `TERM_PROGRAM` wins. `detectTerminalCapabilities` uses it after every other terminal check, and now checks screen before it.
- `packages/tui/src/terminal-image.ts`: `detectCapabilitiesFromEnvironment` uses it as well, after every other terminal check including herdr and JetBrains, so the runtime detector agrees. tmux and screen are still checked first, and `PI_HYPERLINKS` still overrides.
- `packages/tui/test/terminal-image.test.ts`, new cases:
  - a VS Code terminal over WSL with no `TERM_PROGRAM` (the reported environment) gets hyperlinks;
  - the Git extension's handle alone does not;
  - a plain `xterm-256color` stays off;
  - `PI_HYPERLINKS=0` wins;
  - inside tmux in VS Code the tmux probe still decides;
  - another `TERM_PROGRAM`, screen and the JetBrains terminal each win over the inherited marker, in both detectors.
- `packages/tui/test/kitty-graphics-probe.test.ts`: a herdr pane started from a VS Code terminal keeps the Kitty graphics probe (senpi #3698), and the file's environment reset now clears the VS Code variables.

### Why

In a VS Code terminal connected to WSL, `TERM_PROGRAM` was empty, so detection fell to the default `hyperlinks: false`. senpi printed tool-output paths as plain text, and Ctrl+click opened nothing.

### Why an extension could not handle it

Terminal capabilities are detected inside the TUI package before any extension runs.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal-capabilities.ts` and `packages/tui/src/terminal-image.ts`: the VS Code branch of each detector.

## 2026-10-18 - A key release alone does not re-arm a yielded main-screen mouse (senpi#3604 follow-up)

### What changed

- `packages/tui/src/tui-main-screen.ts`: while the mouse is yielded to the terminal, input re-arms tracking only when it is neither a terminal report nor a Kitty key release (`isKeyRelease`).

### Why

- With the Kitty keyboard protocol, a key held while the first wheel notch arrives sends its release afterwards, which re-armed tracking at once and cost another notch. Regression: `packages/tui/test/tui-main-screen-mouse.test.ts` ("a Kitty key release alone does not re-arm after a yield").

### Why an extension could not handle it

- Mouse tracking and input routing belong to the renderer.

### Expected merge conflict zones

- LOW: the re-arm condition in `TuiMainScreen.handleMouseInput`.

## 2026-10-23 - Product copy punctuation (senpi#4040)

### What changed

- `packages/tui/src/utils.ts`: replace em dashes in copy with ordinary punctuation, or document an intentional non-copy lint exception.

### Why

- The product-copy oxlint rule rejects em dashes in strings, templates and JSX text. Existing copy must pass it without changing control flow or punctuation matching.

### Why an extension could not handle it

- These source strings and lint directives are read before runtime extensions can rewrite them.

### Expected merge conflict zones

- The listed copy strings and adjacent lint comments only.


## 2026-10-19 - Never signal a child whose spawn failed (senpi#3706)

### What changed

- `packages/tui/src/autocomplete.ts`: its stop/timeout/abort path signals the child only when it has a pid, instead of calling `kill()` on it directly.

### Why

On Node before 24.22.0 / 26.10.0 (nodejs/node#65052), `kill()` on a child whose spawn failed (no pid) becomes `kill(0, signal)` and signals the caller's own process group, killing senpi and the rest of the terminal's foreground job.

### Why an extension could not handle it

The affected calls are inside core stop paths; nothing outside them owns those child processes.

### Expected merge conflict zones

The single `kill()` call on each listed path's stop/timeout/abort branch.

## 2026-10-19 - herdr Kitty graphics probe (senpi#3698)

### What changed

- `packages/tui/src/terminal-capabilities.ts`: `TerminalCapabilities` gains an optional `imageProbe: "kitty"` set only while image support is still unknown and a runtime probe can settle it.
- `packages/tui/src/terminal-image.ts`: detection recognizes herdr panes (`TERM_PROGRAM=herdr` / `HERDR_ENV=1`) — images stay off until probed, `imageProbe` is set, and the probe answer is latched process-wide (`setProbedImageProtocol`) so focus-event cache resets re-detect to the same result. Explicit `PI_IMAGE_PROTOCOL` / capability overrides strip the flag and keep precedence.
- `packages/tui/src/tui.ts`: `TuiBase.start()` writes a 1x1 RGBA Kitty graphics query when the flag is set; `handleTerminalInput` consumes the matching APC reply. OK enables kitty (plus the `CSI 16 t` cell-size query and a repaint); an error, a reply for another id, or silence within 500 ms keeps the text fallback, so graphics sequences are never emitted blind. `stop()` drops a pending probe without resolving the latch.
- `packages/tui/src/kitty-graphics-probe.ts` (fork-only): query builder, response classifier, timeout constant.

### Why

herdr panes set no environment variable identifying the outer terminal, so env-only detection disabled images inside herdr even when the outer terminal renders Kitty graphics (tool images fell back to `[image: <mime>]`); enabling kitty unconditionally instead leaks raw escape sequences when the outer terminal cannot render them (herdrdev/herdr#5295).

### Why an extension could not handle it

The probe is terminal I/O inside `TuiBase.start()` / `handleTerminalInput()` plus capability detection state in `terminal-image.ts`, both below any extension hook.

### Expected merge conflict zones

- MEDIUM: `detectCapabilitiesFromEnvironment` and the override merge in `packages/tui/src/terminal-image.ts`.
- LOW: `TuiBase.start()`/`stop()` and the `handleTerminalInput()` consume hooks in `packages/tui/src/tui.ts`; the `TerminalCapabilities` interface in `packages/tui/src/terminal-capabilities.ts`.


## 2026-10-18 - Main-screen hands the wheel back to the terminal while a mouse lease is held (senpi#3604)

### What changed

- `packages/tui/src/tui-main-screen.ts`: the first wheel report (button bit 64) while mouse tracking is on writes `MOUSE_TRACKING.disable` and enters a `yielded` state that keeps the lease; later mouse reports are consumed without dispatch. The next input that is not a terminal report (a key press or paste) re-arms tracking through `applyMouseTracking(true)` and still reaches the focused component. `applyMouseTracking` and `beforeTerminalStop` clear the state, so a released and re-acquired lease arms normally. `mouseCaptureState()` reports `"off" | "armed" | "yielded"`.
- `packages/tui/src/tui.ts`: `TuiBase.mouseCaptureState()` (`"armed"` while an enabled lease exists, else `"off"`); `isTerminalReport` is exported for the main-screen renderer.

### Why

- In main-screen mode the transcript lives in the terminal's scrollback, which the app cannot scroll. With `?1000` on (a pending ask-user question holds a lease for clickable options), the terminal stopped scrolling and the renderer swallowed the wheel reports, so the wheel did nothing until the question was answered.
- Tests: `packages/tui/test/tui-main-screen-mouse.test.ts` (yield on wheel, re-arm on a key that still reaches the editor, clicks dead while yielded and live after re-arm, no re-arm on terminal reports or focus changes, re-acquire after release).

### Why an extension could not handle it

- Mouse tracking bytes and input routing belong to the renderer; extensions only hold leases.

### Expected merge conflict zones

- MEDIUM: `TuiMainScreen.handleMouseInput` and `applyMouseTracking`. LOW: `TuiBase.mouseCaptureState`, the `isTerminalReport` export.

## 2026-10-18 - Old WezTerm on Windows gets the image placeholder instead of a blank gap (Fixes senpi#3596)

### What changed

- `packages/tui/src/terminal-image.ts`: the WezTerm branch of `detectCapabilitiesFromEnvironment` reports `images: null` with `imageHint` when `isOldWindowsWezTerm(TERM_PROGRAM_VERSION, process.platform)` is true; `imageFallback` appends `imageHint` to the placeholder text. An explicit image choice (`PI_IMAGE_PROTOCOL` in `detectCapabilities`, an `images` override in `getCapabilities`) drops the detected hint through `withoutImageHint`, and `setCapabilityOverrides` compares `imageHint` too.
- `packages/tui/src/terminal-capabilities.ts`: `TerminalCapabilities` gains optional `imageHint`, and `detectTerminalCapabilities` applies the same WezTerm rule.
- `packages/tui/src/wezterm-windows-images.ts` (new): the version gate (`MIN_WEZTERM_WINDOWS_IMAGES_VERSION = 20250208-160106`, the build that bundled ConPTY 1.22) and the hint text. Missing or malformed versions and non-Windows platforms keep Kitty images; `PI_IMAGE_PROTOCOL` still overrides.

### Why

- `packages/tui/src/terminal-image.ts`: on Windows, WezTerm 20240203 (the latest stable) bundles a ConPTY that drops the Kitty graphics APC while passing plain text and OSC 1337, so images left blank rows. A byte capture through each bundled ConPTY showed the APC dropped by the 20240203 and 1.19 builds and delivered by 1.22 (nightly 20261010).

### Why an extension could not handle it

- `packages/tui/src/terminal-image.ts`: capability detection and the placeholder text are renderer internals with no extension hook.

### Expected merge conflict zones

- `packages/tui/src/terminal-image.ts`: the WezTerm branch of `detectCapabilitiesFromEnvironment`, the import block, the override merges in `detectCapabilities` and `getCapabilities`, the `setCapabilityOverrides` equality check, and the tail of `imageFallback`.

## 2026-10-18 - WSL and split-delivery Alt+key input reassembly (Refs senpi#3628)

### What changed

- `packages/tui/src/terminal.ts`: `resolveEscapeTimeoutMs` takes an optional `platform` (default `process.platform`) and resolves WSL sessions to the 100ms remote reassembly window (renamed from the SSH-only constant) through the new fork-only `wsl-session.ts` `isWslSession` (env markers plus a `/proc/version` fallback); the plain default rises from 10ms to the standard 50ms.
- `packages/tui/src/stdin-buffer.ts`: `DEFAULT_ESCAPE_TIMEOUT_MS` rises from 10ms to 50ms, and `process()` releases a pending lone ESC whose arrival gap exceeds the escape window through the fork-only `escape-window.ts` `isStaleEscape` before appending the new chunk. The clock decides, not flush-timer delivery.

### Why

- `packages/tui/src/terminal.ts`: Alt+Q (dequeue) on WSL arrived as ESC and q split across reads on the WSL interop pipe; the 10ms window flushed the ESC alone, so the chord never reached the keybinding layer.
- `packages/tui/src/stdin-buffer.ts`: the same split on any transport now merges inside the standard 50ms window, and an over-window gap is deterministically released as a lone Escape (clock-gap decision at delivery time, independent of flush-timer ordering).

### Why an extension could not handle it

- `packages/tui/src/terminal.ts`: ProcessTerminal constructs the StdinBuffer internally; the escape reassembly window is terminal-lifecycle state.
- `packages/tui/src/stdin-buffer.ts`: input framing runs before extensions see any key event.

### Expected merge conflict zones

- `packages/tui/src/terminal.ts`: `resolveEscapeTimeoutMs` and the escape-timeout constants.
- `packages/tui/src/stdin-buffer.ts`: `DEFAULT_ESCAPE_TIMEOUT_MS` and the `process()` gap accounting.

## 2026-10-18 - Rows inserted above the viewport never scroll stale live-area rows into the scrollback (senpi#3649)

### What changed

- `packages/tui/src/tui.ts`:
  - The insert-scroll fast path now comes from `planViewportInsertScroll` in the new fork-only `viewport-insert-scroll.ts`. The plan also requires that the rows the scroll region pushes out of the viewport are the new frame's rows at those indexes and that the frame does not read as rows moved down from above (`shiftedBlockMoved`, which identical rows cannot fake); a frame whose rows were inserted at or above the viewport top takes the general repaint paths instead.
  - `renderHeldRepaint` starts its rewrite where the old viewport's rows moved to (`insertedAboveViewport` in the new fork-only `viewport-shift.ts`), so rows that already sit in the scrollback are not written into it again. A shift counts only when the frame reads as rows moved down from above (`shiftedBlockMoved` in `viewport-shift.ts`: the skipped rows are exactly the rows already in the scrollback right above the old viewport, and the block above that keeps matching the shift holds at least one row that really moved, since identical blank or repeated rows prove nothing) and most old visible rows reappear at it; an in-place re-layout plus an append (the #2836 streamed table) keeps the old start, so no on-screen row goes missing from the scrollback. The rows inserted above stay stale until the existing catch-up replay, as the held contract already allows.
- `packages/tui/test/regression-3649-live-area-insert-above.test.ts` covers both paths, the catch-up, the multiplexer path, a re-layout plus append under a tall live area, a plain append over identical rows across the viewport top, and an insertion above with identical rows right above the live area.

### Why

- `packages/tui/src/tui.ts`: with a tall /btw panel the live area fills the screen, so a running eval's expanded output grows at or above the viewport top. The scroll-region path then dropped the eval rows and pushed the stale top rows of the live area out of the viewport, and during a turn the held repaint re-pushed the rows above the viewport on every frame, so the panel and the eval output piled up and overwrote each other.

### Why an extension could not handle it

- `packages/tui/src/tui.ts`: the choice of repaint path and the rows written into native scrollback are private renderer state (`previousLines`, viewport top, hardware cursor, synchronized frame writes).

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: the `insertScrollPlan` call in `doRender()`, the removed `createViewportInsertScrollPlan` method and `MAX_SCROLL_DIFF_ROWS` constant, and the start row of `renderHeldRepaint()`.

## 2026-10-12 - Render diagnostics honor the caller's temporary directory (Refs senpi#3064)

### What changed

- `packages/tui/src/tui.ts`: PI_TUI_DEBUG render dumps use `path.join(os.tmpdir(), "tui")` rather than literal `/tmp/tui`.
- The diagnostic-permissions fixture uses its own temporary root for TMPDIR/TEMP/TMP and removes that entire root after the test.

### Why

- `packages/tui/src/tui.ts`: a workspace test left the shared `/tmp/tui` directory outside the run owner. Render dumps must follow the caller's configured temp ownership.

### Why an extension could not handle it

- `packages/tui/src/tui.ts`: the renderer chooses and creates the diagnostic path.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: PI_TUI_DEBUG path construction and diagnostic file permissions.

## 2026-10-07 - Multiplexer focus events and width changes repaint the viewport only (senpi#1704)

### What changed

- `packages/tui/src/tui.ts`:
  - `handleTerminalInput`: inside a multiplexer (when the mux scrollback is preserved), a focus-out event repaints nothing. A focus-in resets the capability cache, invalidates, and marks one viewport repaint (`#muxViewportRepaintPending`) instead of `requestRender(true)`, which reset every cached frame and re-emitted the whole buffer.
  - `doRender`: a width change inside a multiplexer repaints the re-wrapped viewport through `renderMuxViewportRepaint(..., "absolute")`. The repaint homes the cursor, because the pane already re-wrapped the screen. A pending focus repaint goes through `renderMuxViewportRepaint` too, with relative homing; it follows rows a queued frame added to the bottom, keeps the viewport top after a shrink (as the deleted-lines path does), and `stop()` and a width change clear the pending flag. A forced render (`previousWidth` -1) keeps the full-render path. An image row in the viewport still falls back to the no-3J full render.
  - `renderMuxViewportRepaint` takes a `home` argument (`relative` by default, as before).
- `packages/tui/test/mux-scrollback.test.ts`:
  - new: a focus event repaints at most the visible rows (and focus out nothing), and a width change rewrites only the visible rows with no screen or scrollback clear;
  - the existing mux width-change test now asserts a home plus a viewport repaint instead of a screen clear.

### Why

In a tmux pane, each focus event and each width change cleared the screen and re-emitted every line of the transcript buffer. That scrolled a full copy of the transcript into the pane's history per event (about 1.7k lines each, with a ~1.9k-line transcript), evicted real history, and flashed the pane mid-replay.

### Why an extension could not handle it

The render path and the focus handling belong to the TUI renderer.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: the focus branch of `handleTerminalInput`, the `widthChanged` branch of `doRender`, and `renderMuxViewportRepaint`'s signature and homing.

## 2026-10-07 - Hold the scrollback replay while a reply streams (senpi#2836)

### What changed

- `packages/tui/src/tui.ts`:
  - new `setScrollbackReplayHold(true | false | "until-input")` and `catchUpScrollback()`.
  - While held, a main-screen frame that changes rows above the viewport while the line count changes takes `renderHeldRepaint()` instead of `renderScrollbackReplay()`. That rewrites the frame from the old viewport top down, so rows that scroll off land in scrollback in their current form, without `ESC[3J`. A user scrolled up keeps their place.
  - Rows above the old viewport stay as the terminal shows them and are marked stale.
  - The first key press, or `catchUpScrollback()`, triggers one catch-up replay. `"until-input"` keeps holding until that key press.
  - What counts as a key press is decided after the color, color-scheme and other report consumers have run. `isTerminalReport()` excludes anything the terminal sends on its own: mouse and wheel reports, OSC/DCS/APC replies, DEC private reports such as the `ESC[?997;1n` theme flip, and window and cell-size reports.
  - A pending catch-up that a resize frame skips leaves the rows marked stale for the next key press. `stop()` and forced resets clear the stale and pending flags. `stop()` keeps the hold itself, because the hold belongs to the turn: a `stop()`/`start()` handover for an external editor or a suspend mid-turn must not drop it. OSC/DCS/APC count as reports only with a body after the introducer, so a legacy Alt+] / Alt+Shift+P / Alt+_ key press still catches up.
  - The multiplexer path, idle frames, resize and image rows behave as before.
- `packages/tui/test/scrollback-replay-hold.test.ts`, a real `TUI` on a counting `VirtualTerminal` (60x12):
  - a table widening every row streamed 30 rows deep causes 0 replays, and the newest row is on screen;
  - a reader scrolled up 6 rows stays on the same row;
  - 0 replays at turn end, all 30 rows in scrollback (some at older widths), exactly one replay at the next key that leaves every row at the final width, and none at the key after;
  - idle frames still replay;
  - mux panes still never replay, held or not;
  - a wheel report, an OS theme flip, a cell-size reply and a late OSC reply leave a scrolled-up reader in place;
  - after the turn, the next key releases the hold, so later updates replay normally again;
  - the hold survives a `stop()`/`start()` handover mid-turn;
  - a legacy `ESC]`, `ESC P` or `ESC _` key press catches up.

  The first three fail on main. Removing the report filter fails the reports test, and making `"until-input"` never release fails the release test. Dropping the hold in `stop()` fails the handover test, and dropping the body check fails the Alt-key test.

### Why

A main-screen terminal cannot report its scroll position. Any frame that changed rows above the viewport replayed the whole scrollback, which throws a reader who scrolled up during a streaming reply back to the top, once per update.

### Why an extension could not handle it

Repaint decisions live inside the TUI renderer, below any extension.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: the two non-mux `renderScrollbackReplay` call sites in `doRender()`, the start of `handleTerminalInput()`, and the new methods next to `renderNow()` and `renderMuxViewportRepaint()`.

# TUI delta rendering fork changes

## 2026-10-04 - Accepting a suggestion list that predates the text re-queries instead of splicing

### What changed

- `packages/tui/src/components/editor.ts`: `applyAutocompleteSuggestions()` records the text and cursor the shown list was computed for. When Tab, or Enter on a non-slash list, arrives after either changed, the editor re-queries the provider for the current token (`acceptRefreshedAutocomplete()`, `AutocompleteRequestOptions.acceptSelection`) and applies the best match of the fresh suggestions instead of the stale selected item.

### Why

- `applyCompletion()` was called with the cached `autocompletePrefix` against the live line. While a slow refresh was pending (an `fd` walk over `$HOME` takes longer than a typing gap), the `@` list stayed on screen and accepting it spliced the stale item into the new text: `@~/Dev` + Tab gave `@~/De@go/` instead of `@~/Developer/`.

### Why an extension could not handle it

- The key handling, the cached prefix, and the request sequencing are private to `Editor`; an `AutocompleteProvider` only sees the prefix it is handed.

### Expected merge conflict zones

- `packages/tui/src/components/editor.ts`: the autocomplete field declarations, the Tab and confirm branches of the autocomplete-mode input handler, `runAutocompleteRequest()`, `applyAutocompleteSuggestions()`, `clearAutocompleteUi()`, and the request option signatures.

## 2026-10-03 - The paste burst window is configurable and longer over SSH (senpi#2622)

### What changed

- `packages/tui/src/terminal.ts`: `resolveBurstWindowMs()` returns `PI_TUI_BURST_WINDOW_MS` when it is a finite number of at least 0, otherwise 100 ms over SSH (`SSH_CONNECTION` / `SSH_TTY`) and 20 ms locally, mirroring `resolveEscapeTimeoutMs()`. `ProcessTerminal.setupStdinBuffer` passes it to `StdinBuffer` as `burstWindowMs`; `0` never holds a line break.

### Why

- The marker-free paste fallback (#2606) held a trailing line break for a fixed 20 ms on every transport, so paste chunks arriving further apart (routine over SSH) still split into separate prompts, with no way to widen the window (reported in senpi#2622).

### Why an extension could not handle it

- Stdin framing and the terminal's environment-derived settings are set up before any extension runs.

### Expected merge conflict zones

- `packages/tui/src/terminal.ts`: the escape/burst constants, `resolveBurstWindowMs()` after `resolveEscapeTimeoutMs()`, and the `StdinBuffer` construction in `setupStdinBuffer`.

## 2026-10-03 - A held paste line break survives an empty read and never joins a late paste (senpi#2621)

### What changed

- `packages/tui/src/stdin-buffer.ts`: `process()` clears the burst-release timer only once a read adds input, so a read that returns early (an empty decode of half a multibyte character, a dropped mouse fragment) keeps a held line break's release on time. When a read arrives while a line break is held, the clock decides: outside `burstWindowMs` the held break is released first (as Enter, or as the end of the paste it closes), so it never joins a later read's paste; inside the window it joins the read as before.

### Why

- An empty decoded read cleared the release timer and returned before re-arming it, so the held line break was stranded; when the rest of the character arrived, the break was prepended and glued into a paste, and an Enter never submitted (reported in senpi#2621).

### Why an extension could not handle it

- Stdin framing happens before any input reaches an extension.

### Expected merge conflict zones

- `packages/tui/src/stdin-buffer.ts`: the top of `process()` and the held-line-break block after `this.buffer += str`.

## 2026-10-03 - Coalesce marker-free paste bursts into one paste event (senpi#2600)

### What changed

- `packages/tui/src/stdin-buffer.ts`: `StdinBuffer` recognises a marker-free paste from stdin framing. A read with no ESC bytes that carries two or more line breaks (`\n`, `\r\n`, `\r`), or text after a line break, plus pasted text emits one `paste` event instead of per-character `data` events; typing delivers one key per read, so a read of bare Enters stays keystrokes and is forwarded at once. Text plus a trailing line break that arrives inside `burstWindowMs` (default 20ms) of the previous input holds the line break until the next read, a flush or the timeout, so a paste split across reads still lands as one block; a line break held within the window right after such a paste is released as part of the paste, never as Enter. Keystroke-paced input (gap above the window, first-ever input, ESC-bearing sequences, bracketed pastes) flows through the previous paths byte-identically. New options `burstWindowMs` and `now` (clock injection for tests).

### Why

- Terminals that do not send bracketed-paste markers deliver a multiline paste as plain text with newline bytes, so every line submitted as its own prompt: a 50-line paste became about 50 messages and the agent answered the last line (reported downstream in code-yeongyu/oh-my-openagent#9463).

### Why an extension could not handle it

- By the time an `input` event reaches an extension the host has already admitted one message per line: `agent-session.ts` awaits `emitInput` per message, so a later fragment is never dispatched until the earlier one resolves, and `InputEventResult` (`continue` | `transform` | `handled`) can only pass, rewrite, or consume that single event. Only stdin framing sees the burst before it becomes messages.

### Expected merge conflict zones

- `packages/tui/src/stdin-buffer.ts`: the `process` framing tail around `extractCompleteSequences`, the `pasteMode` marker block, `flush`/`clear`.
- `packages/tui/test/stdin-buffer.test.ts`: the `StdinBuffer unbracketed paste bursts` block.

## 2026-10-02 - Frame-line byte accounting for the memory report (senpi#1960)

### What changed

- `packages/tui/src/tui.ts`: `TuiBase.setPreviousLines` maintains a process-global frame-line byte total (`senpi.tui.frame-line-bytes`), released on stop/forced reset; `frameLineBytesTotals()` reports the sum over live TUIs.
- `packages/tui/src/index.ts`: exports `frameLineBytesTotals` and `FrameLineBytesTotals`.

### Why

- senpi#1960: the TUI holds the whole frame in `previousLines` for the differential pass, so a long session's transcript cost lives there. Making it measurable lets the memory report attribute the growth; no eviction is added (the terminal has no per-card visibility to evict on).

### Why an extension could not handle it

- Frame retention is renderer-internal; only the renderer can measure it without changing render output.

### Expected merge conflict zones

- LOW: additive module-level counter and the accounting inside `setPreviousLines`; no render-path behavior changes.

## 2026-10-01 - Bound the line normalization memo (senpi#2508)

### What changed

- `packages/tui/src/tui.ts`: `normalizeLine` (the windowed repaint path) drops the oldest half of `normalizeMemo` once it holds more than twice the frame's lines (at least 4,096 entries). Full passes still rebuild the memo from the current frame.

### Why

The windowed path only ever added entries, so every distinct line drawn during a long run (spinner frames, streamed text) stayed in the memo. After a 10-minute event stream it held about 3.4 MB of map storage plus the line strings, the largest retainer in a heap-snapshot diff against a cold open of the same session.

### Why an extension could not handle it

This is the renderer's own cache.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: `normalizeLine` and the static fields beside `SEGMENT_RESET`.

## 2026-10-01 - Render revisions keep long transcripts out of every frame (senpi#2508)

### What changed

- `packages/tui/src/tui.ts`: `Component.getRenderRevision?()` lets a component promise that its output is unchanged until the number changes; `nextRenderRevision()`/`currentRenderRevision()` are a process-wide clock every revision change draws from, and `CompositeRevision` derives a revision from children, re-reading them only after the clock moved. Plain `Container`s report their children's revision (subclasses opt in), and structural mutators move the clock. `Container.render` joins child arrays with native `concat` (`joinLineArrays`). A frame whose line count changed reuses the previous normalized prefix and normalizes only the changed tail (`applyResizedLineResets`). Image presence of the committed frame is measured once per frame array instead of twice per frame over every line.
- `packages/tui/src/tui.ts` (frame rows): `renderAtFrameRow`/`claimFrameRow` let a container learn the absolute row where it renders, and `frameScrollbackRows()` reports how many leading rows of the last main-screen frame are in native scrollback, so containers can keep content there unchanged instead of forcing a full scrollback replay.
- `packages/tui/src/tui.ts` (history size): `mainScreenHistoryLines()` sizes the main-screen history from the terminal's scrollback where it can be read (tmux `history-limit`, `PI_TUI_HISTORY_LINES`), else 2,000 lines, at least two screens and at most 5,000; `frameMode()` tells containers which renderer is drawing.
- `packages/tui/src/tui-main-screen.ts`: click staleness is checked by capturing the committed frame and component list at press and comparing at release, instead of walking the component tree and copying every line on every frame.
- `packages/tui/src/components/text.ts`, `packages/tui/src/components/markdown.ts`, `packages/tui/src/components/spacer.ts`, `packages/tui/src/components/box.ts`, `packages/tui/src/components/mouse-region.ts`: exact instances report a revision (Box and MouseRegion from their children); subclasses must opt in because they may render more than the base state (e.g. the animated `Loader`). Only revision-reporting instances advance the shared clock.
- `packages/tui/src/index.ts`: export the revision API, `joinLineArrays`, `dispatchMouseEvent` and `TuiMouseDispatchResult`.

### Why

Every frame, including every keystroke, re-rendered and re-scanned the whole transcript, so keystroke latency grew with session length. Containers can now reuse settled history, and the renderer no longer pays O(lines) passes for unchanged prefixes.

### Why an extension could not handle it

Render scheduling, line normalization, diffing and the component contract live in the renderer core.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: `Component` interface, `Container`, `applyViewportLineResets`, `setPreviousLines`, mouse frame bookkeeping.
- `packages/tui/src/tui-main-screen.ts`: `doRender` and press/release handling.
- `packages/tui/src/components/{text,markdown,spacer,box,mouse-region}.ts`: invalidation and cache fields.

## 2026-10-02 - Share the direct Warp-on-WSL session predicate

### What changed

- `packages/tui/src/terminal.ts`: extracts `isWarpWslSession` from the Shift+Enter normalizer, retaining the Linux, non-empty Warp marker, validated interop socket, and SSH/multiplexer boundaries. The normalizer still checks only standalone LF input.
- `packages/tui/src/index.ts`: exports `isWarpWslSession` so coding-agent clipboard defaults reuse the same environment boundary instead of duplicating detection.

### Why

- Clipboard shortcuts and Shift+Enter must agree on which direct Warp-on-WSL sessions qualify for compatibility behavior.

### Why an extension could not handle it

- Session detection is shared by TUI input normalization and the host's default keybinding table, before optional extensions load.

### Expected merge conflict zones

- LOW: the Warp normalization helper in `packages/tui/src/terminal.ts` and terminal exports in `packages/tui/src/index.ts`.

## 2026-10-01 - Optional command arguments submit on picker Enter (senpi#2479)

### What changed

- `packages/tui/src/autocomplete.ts`: add `SlashCommand.requiresArguments`; when omitted, a declared `argumentHint` means arguments are required.
- `packages/tui/src/slash-command-autocomplete.ts`: derive `awaitsArguments` from an explicit `requiresArguments`, falling back to whether an `argumentHint` is present (or a prebuilt item's explicit flag).

### Why

Optional-argument commands such as `/model` must submit on the first Enter; required-argument commands still complete and wait.

### Why an extension could not handle it

The shared autocomplete provider determines the editor's submission decision before command dispatch.

### Expected merge conflict zones

- `packages/tui/src/autocomplete.ts`: slash command metadata.
- `packages/tui/src/slash-command-autocomplete.ts`: command item construction.

## 2026-09-30 - Sync with upstream v0.99.1 (6a4af07d6): tui package

### What changed

- `packages/tui/src/autocomplete.ts`: What changed: adopted upstream CJK-punctuation separators, prose wrappers (`(`, `[`, `{`, `<`, backtick) before `@`/path tokens, quoted-path suffix handling, trigger/debounce patterns and CJK letter auto-trigger, directory-first sort by label. Kept fork: `$` trigger character, `dollar-invocation-autocomplete.ts`, `slash-command-autocomplete.ts` (`getSlashCommandSuggestions` with contextual skill discovery); upstream's bare-name/full-name skill split in the slash branch is not adopted. Why: CJK and wrapped-path completion fixes; fork skill discovery contract pinned by `test/autocomplete-slash.test.ts`. Why an extension could not handle it: editor/autocomplete core. Expected merge conflict zones: autocomplete imports, slash branch of `getSuggestions`, `DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS` block.
- `packages/tui/src/components/box.ts`: What changed: adopted upstream unpadded child-line cache (identity comparison per frame). Upstream's direct `bgFn(padded)` is NOT adopted: Box keeps `applyBackgroundToLine` so the fork's nested-background restore (d0bf401858) still applies inside boxes. Why: the auto-merge silently dropped the fork background fix for every Box. Why an extension could not handle it: component rendering. Expected merge conflict zones: `applyBg`.
- `packages/tui/src/components/editor.ts`: What changed: adopted upstream CJK-punctuation separators, prose wrappers (`(`, `[`, `{`, `<`, backtick) before `@`/path tokens, quoted-path suffix handling, trigger/debounce patterns and CJK letter auto-trigger, directory-first sort by label. Kept fork: `$` trigger character, `dollar-invocation-autocomplete.ts`, `slash-command-autocomplete.ts` (`getSlashCommandSuggestions` with contextual skill discovery); upstream's bare-name/full-name skill split in the slash branch is not adopted. Why: CJK and wrapped-path completion fixes; fork skill discovery contract pinned by `test/autocomplete-slash.test.ts`. Why an extension could not handle it: editor/autocomplete core. Expected merge conflict zones: autocomplete imports, slash branch of `getSuggestions`, `DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS` block.
- `packages/tui/src/components/markdown.ts`: What changed: kept the fork module-level `parseCache` (keyed by content hash, survives theme and width invalidation, cleared only by `clearRenderCache`); upstream's per-instance `cachedTokens` is not added because the fork cache already covers it. Why: same intent, fork cache is a superset. Why an extension could not handle it: component internals. Expected merge conflict zones: token parse block in `render`.
- `packages/tui/src/fuzzy.ts`: What changed: fork `scoreMatch` now finds each query character with native `indexOf` (upstream "native substring" search); fork swap variants, `fuzzyMatchLower` and `isWordBoundaryPrefix` kept. Why: upstream fuzzy performance fix. Why an extension could not handle it: core helper. Expected merge conflict zones: `scoreMatch` loop.
- `packages/tui/src/index.ts`: What changed: adopted upstream DA1 accounting (`pendingKeyboardProtocolDeviceAttributes`; unowed DA1 replies are forwarded) and reassembled negotiation sequences; `TERM=*-direct` counts as truecolor in both the legacy and the fork `detectTerminalCapabilities` paths; Kitty cell-aspect optimization; `getTerminalColorMode`; `oklabToOkhslLightness` export. Kept fork: cursor-position negotiation + `issueCursorQuery`, private-response discard, all EIO/dead-terminal guards, terminal-capabilities module split, `expandPasteMarkers` export. Why: upstream terminal fixes on the fork terminal module layout. Why an extension could not handle it: terminal protocol core. Expected merge conflict zones: stdin data handler, `handleKeyboardProtocolNegotiationSequence`, terminal-image imports, index native-platform/paste exports.
- `packages/tui/src/latex.ts` (deleted): deleted in this sync (see the lane decision record).
- `packages/tui/src/terminal-image.ts`: What changed: adopted upstream DA1 accounting (`pendingKeyboardProtocolDeviceAttributes`; unowed DA1 replies are forwarded) and reassembled negotiation sequences; `TERM=*-direct` counts as truecolor in both the legacy and the fork `detectTerminalCapabilities` paths; Kitty cell-aspect optimization; `getTerminalColorMode`; `oklabToOkhslLightness` export. Kept fork: cursor-position negotiation + `issueCursorQuery`, private-response discard, all EIO/dead-terminal guards, terminal-capabilities module split, `expandPasteMarkers` export. Why: upstream terminal fixes on the fork terminal module layout. Why an extension could not handle it: terminal protocol core. Expected merge conflict zones: stdin data handler, `handleKeyboardProtocolNegotiationSequence`, terminal-image imports, index native-platform/paste exports.
- `packages/tui/src/terminal.ts`: What changed: adopted upstream DA1 accounting (`pendingKeyboardProtocolDeviceAttributes`; unowed DA1 replies are forwarded) and reassembled negotiation sequences; `TERM=*-direct` counts as truecolor in both the legacy and the fork `detectTerminalCapabilities` paths; Kitty cell-aspect optimization; `getTerminalColorMode`; `oklabToOkhslLightness` export. Kept fork: cursor-position negotiation + `issueCursorQuery`, private-response discard, all EIO/dead-terminal guards, terminal-capabilities module split, `expandPasteMarkers` export. Why: upstream terminal fixes on the fork terminal module layout. Why an extension could not handle it: terminal protocol core. Expected merge conflict zones: stdin data handler, `handleKeyboardProtocolNegotiationSequence`, terminal-image imports, index native-platform/paste exports.
- `packages/tui/src/tui.ts`: What changed: adopted upstream v0.99.1 terminal color query (`queryTerminalColors`: OSC 10/11 + OSC 4 palette 0-15 + trailing DA1, `onLateReply`, `consumeTerminalColorResponse`), mouse forwarding that keeps keyboard focus on the forwarding host (`dispatchMouseEvent` focusTarget), and "never hide the cursor after stop()". Upstream's `hideTerminalCursor` guard is ported into the fork's `#setCursorVisibility` (hide calls are ignored while `stopped`) instead of a second cursor path. Kept fork: concrete legacy `TUI` class + `TuiBase` (no upstream `interface TUI`), viewport insert/scroll plans, render stats, bounded normalization, cached cursor visibility, tmux focus-event capability refresh for main-screen mode, and the fork's removal of the eager hide in `setShowHardwareCursor`. Removed with upstream: `queryTerminalBackgroundColor`, `queryTerminalColorScheme` (DSR 996), `consumeOsc11BackgroundResponse`. Why: upstream system theme (D-14) and theme-controller read terminal colors through `queryTerminalColors`; the fork renderer contract stays the owner of cursor state. Why an extension could not handle it: renderer lifecycle, terminal input demux and cursor ownership live in `TuiBase`. Expected merge conflict zones: top-level interface/const block after `PendingTerminalColorQuery`, the `TUI` contract docblock, `setShowHardwareCursor`, overlay show/hide cursor lines, `handleTerminalInput` prologue.
- `packages/tui/src/utils.ts`: What changed: adopted upstream allocation-free `ansiCodeLength`/`asciiVisibleWidth` fast path (styled lines skip grapheme segmentation after theme changes), single-pass escape stripping, `updateTrackerFromText`/`splitIntoTokensWithAnsi` indexOf scanning, CJK autocomplete separator regexes. Kept fork: rotating two-generation width cache + `__widthCacheStats`, `coalesceAdjacentSgr`, background restore in `applyBackgroundToLine`; the fork DCS (tmux passthrough, doubled-ESC aware) branch is ported into `ansiCodeLength` so DCS stays stripped on every path. Why: upstream render-cost work plus fork tmux passthrough correctness. Why an extension could not handle it: width/ANSI primitives are core. Expected merge conflict zones: `ansiCodeLength` OSC/DCS/APC branches, width cache block.
- `packages/tui/src/tui-alt-screen.ts`: What changed: upstream fullscreen wheel scrolling (`WheelScrollAccelerator`, `WheelScrollLines` incl. `"auto"`, `setWheelScrollLines`, Alt x5 delta computed once and passed to `routeWheel`), string copy-failure messages with a 5 s flash, centered scroll-to-end indicator, WezTerm row clearing before Kitty image frames. Fork mouse-input.ts parsers, `deleteAltScreenKittyImages` rename and click-focus ownership are unchanged. Why: adopted upstream fullscreen wheel acceleration (#9758) on top of the fork's alt-screen. Why an extension could not handle it: wheel routing is inside the alt-screen input loop. Expected merge conflict zones: `TuiAltScreenOptions`, constructor field init, wheel branch of the input handler, `routeWheel` signature.

### Why

Upstream v0.99.1 (6a4af07d6) changed these paths while the fork carries its own behavior; the tui package ports upstream theme/terminal/autocomplete fixes onto the fork renderer (plan D-14, D-15).

### Why an extension could not handle it

The terminal renderer is a separate package below the coding-agent extension layer.

### Expected merge conflict zones

Every path listed above conflicts again where upstream edits the hunks named in its line; the fork-kept constructs named there are the anchors to preserve.

## 2026-09-28 - Picker rows that take arguments wait for them (omo #9042)

### What changed

- `packages/tui/src/autocomplete.ts`: `AutocompleteItem` gains the optional `awaitsArguments` flag.
- `packages/tui/src/slash-command-autocomplete.ts` (fork-only): `getSlashCommandSuggestions` sets `awaitsArguments` on every row whose command declares an `argumentHint`; the hint still leads the description.
- `packages/tui/src/components/editor.ts`: the editor keeps the provider items behind the open list (`autocompleteItems`). Confirming a `/` row whose item has `awaitsArguments` applies the completion (`/name `), closes the picker, and returns without submitting; other `/` rows still fall through to submit. `submitValue()` passes `{ rawText }` (the text before trimming) as the second `onSubmit` argument.
- `packages/tui/src/editor-component.ts`: new `EditorSubmitDetails` and the optional second `onSubmit` parameter. `packages/tui/src/index.ts` exports the type.

### Why

- Enter on `/skill:ulw-execute` or `/model` in the picker submitted the bare command before the user could type its arguments. The leading-space escape for the coding-agent unknown-command check needs the untrimmed submission, which `onSubmit` never saw.

### Why an extension could not handle it

- The confirm key and the submission trimming live inside `Editor.handleInput`/`submitValue`; an extension editor would have to fork the whole component.

### Expected merge conflict zones

- `packages/tui/src/components/editor.ts`: the `tui.select.confirm` branch, `applyAutocompleteSuggestions`, `clearAutocompleteUi`, and `submitValue`.
- `packages/tui/src/autocomplete.ts`: the `AutocompleteItem` interface. `packages/tui/src/editor-component.ts`: the `onSubmit` declaration. `packages/tui/src/index.ts`: the `./editor-component.ts` export line.

## 2026-09-24 - Fuzzy matching over pre-lowered text (senpi#2087)

### What changed

- `packages/tui/src/fuzzy.ts`: new exported `fuzzyMatchLower(queryLower, textLower)` holds the direct and letter/digit-swap scoring. `fuzzyMatch` lower-cases its inputs and delegates to it, so scoring has one source. `packages/tui/src/index.ts` exports `fuzzyMatchLower` next to `fuzzyMatch`.
- `packages/tui/test/fuzzy.test.ts`: `fuzzyMatchLower` on lower-cased inputs returns exactly what `fuzzyMatch` returns for mixed-case pairs, swap variants included.

### Why

- `fuzzyMatch` lower-cases the whole text on every call. The coding-agent `/resume` search calls it once per token per session over tens of MB of transcript text, so the same text was lower-cased again on every keystroke.

### Why an extension could not handle it

- The scoring lives in the TUI package. A caller outside it can only reach `fuzzyMatch`, which always lower-cases.

### Expected merge conflict zones

- `packages/tui/src/fuzzy.ts`: the `fuzzyMatch` body, now a delegating wrapper above `fuzzyMatchLower`.
- `packages/tui/src/index.ts`: the `./fuzzy.ts` export line.

## 2026-09-23 — Let hosts observe the real stderr destination (senpi#1879)

### What changed

- `packages/tui/src/terminal.ts` accepts a host-owned stderr subscription and releases it on stop. `packages/tui/src/stderr-observer.ts` retains direct-stream observation for ordinary terminals without replacing a later writer during cleanup.

### Why

- A host can redirect stderr to a diagnostic log. Observing calls above that redirect falsely reports visible output and duplicates the working frame.

### Why an extension could not handle it

- Mouse geometry is invalidated inside the terminal, below extension components.

### Expected merge conflict zones

- Terminal construction, external-write observation and stop cleanup. Visible stdout/stderr must continue invalidating stale hit targets.

## 2026-09-22 - Render-error diagnostics follow the host log directory (senpi#2000)

### What changed

- `packages/tui/src/tui.ts`: new module-scoped `defaultDiagnosticLogDirectory()` and `renderErrorLogDirectory`. `TuiBase`'s constructor publishes its resolved `logDirectory` into that module scope, and `logRenderErrorOnce()` writes to it instead of re-deriving `os.homedir()/.senpi/agent`. The default when no host directory is supplied is unchanged.
- `packages/tui/test/render-contract.test.ts`: a throwing child rendered by a TUI constructed with an explicit log directory writes `senpi-debug.log` into that directory and not into a `HOME`-derived path.

### Why

- `logRenderErrorOnce()` is reached from `Container.render()`, which has no TUI instance, so the path was hardcoded from `os.homedir()`. Hosts already pass a resolved agent directory (`logDirectory`), and `pi-debug.log` already honours it; only the render-error diagnostic did not.
- Under a non-default brand the resolved agent directory is not `~/.senpi/agent`, so the only record of a component that throws every frame landed in a directory the operator never reads.
- Suites that quarantine the agent directory but not `HOME` append to the developer's real `~/.senpi/agent/senpi-debug.log`; a single run of the coding-agent progressive-transcript suite was measured growing that file from 19,650 to 19,744 bytes. That leak is what led here, but it is **not** fixed by this change: that suite renders a container directly and never constructs a `TuiBase`, so no host directory is published and the fallback still resolves from `HOME`. Re-measured with this change applied, the same run still grew the file (19,744 -> 19,838). Closing it belongs to the coding-agent test setup, which must quarantine `HOME` the way it already quarantines the agent directory.

### Why an extension could not handle it

- Render containment and its diagnostic live inside `packages/tui`'s render path; an extension cannot reach `Container.render()`'s catch branch or the module-scoped logger.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: the module-scoped diagnostic state block near `DIAGNOSTIC_LOG_MODE`, the `logRenderErrorOnce()` body, and the `TuiBase` constructor's `logDirectory` assignment.

## 2026-09-20 - Keyboard focus requires the ability to receive keys (senpi#1882)

### What changed

- `packages/tui/src/tui.ts`: new `canReceiveKeys()` export; `resolveMouseFocusTarget()` returns `Component | null` and resolves a clicked component that cannot receive keys to the deepest mounted ancestor that can, or to `null`; new private `findKeyFocusOwner()`.
- `packages/tui/src/tui-main-screen.ts`: `applyMouseResult` skips a null focus owner, and the release branch only re-applies the click target's focus when the click handler left focus untouched.
- `packages/tui/src/tui-alt-screen.ts`: same null handling in `applyMouseDispatchResult` (new `applyFocus` parameter) and the same click-handler precedence in `handleMouseEvent`.
- `packages/tui/test/tui-alt-screen.test.ts`: the mouse-aware control keeps capture and drag routing, and the keyboard owner keeps focus. The previous expectation parked focus on a control with no `handleInput`, which is the defect this entry fixes.

### Why

- A clickable row (`MouseRegion`) or tab strip has no `handleInput`. Focusing it made `handleTerminalInput` drop every later keystroke, so answering an ask-user question with the mouse silently killed typing while output kept flowing.
- The release branch applied the click target's focus after the click handler ran, so the composer focus restored by an ask-user submit was immediately overwritten.
- Resolving at the renderer keeps every clickable surface correct without each call site opting in; a per-component opt-in missed the tab strip, which does not use `MouseRegion`.

### Why an extension could not handle it

- Mouse focus ownership is renderer state inside `packages/tui`; an extension cannot reorder focus application around click dispatch.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: `resolveMouseFocusTarget` signature and return type.
- `packages/tui/src/tui-main-screen.ts` and `packages/tui/src/tui-alt-screen.ts`: the click branches of their mouse handlers.

## 2026-09-20 - Resolve native clipboard helpers in the published bundle (senpi#1848)

### What changed

- `packages/tui/src/native-module-path.ts`: resolve the installed TUI entry with `import.meta.resolve`, fall back to `moduleRequire.resolve`, and accept the package-anchored candidate only when the entry is absolute.

### Why

- `packages/tui/src/native-module-path.ts`: Bun can return the bare package specifier from `require.resolve` inside an esbuild chunk. The resulting relative candidate cannot load the native helper, so Ctrl+V silently reads an empty clipboard.

### Why an extension could not handle it

- `packages/tui/src/native-module-path.ts`: native helper discovery belongs to the TUI package, below extension clipboard handling.

### Expected merge conflict zones

- `packages/tui/src/native-module-path.ts`: package resolution and its first candidate. The module-directory and executable-directory fallbacks retain their order.

## 2026-09-17 - Repeated dollar mentions and styled skill tokens (senpi#1778)

### What changed

- `packages/tui/src/dollar-invocation-autocomplete.ts`: `getDollarInvocationContext` completes any `$query` at a whitespace boundary regardless of earlier `$` tokens; slash commands are offered only while the token is the first thing in the prompt; an exact known-skill token closes the popup. New `findDollarSkillMentions(line, knownSkills)` and `knownSkillNames(commands)`.
- `packages/tui/src/autocomplete.ts`: `AutocompleteProvider.getMentionRanges?(line)` and `MentionRange`; `CombinedAutocompleteProvider` implements it from its `skill:` commands.
- `packages/tui/src/components/editor.ts`: `LayoutLine` carries `logicalLine`/`startIndex`; `EditorTheme.mention?` styles resolved mention ranges. Row composition moved to `packages/tui/src/components/editor-line-render.ts` (`renderEditorLine`), which styles the cursor grapheme and each mention fragment separately so the cursor's SGR reset cannot bleed into a mention.

### Why

- senpi#1778: after one `$skill` the popup no longer opened for a later `$`, and a resolved mention was indistinguishable from prose.

### Why an extension could not handle it

- The editor owns row composition and the popup trigger policy.

### Expected merge conflict zones

- MEDIUM: `editor.ts` `render()` cursor branch (replaced by `renderEditorLine`) and the `layoutText` pushes; LOW: `autocomplete.ts` interface.

## 2026-09-14 - Out-of-band tmux frame anchors (#1645)

### What changed

- `packages/tui/src/terminal.ts` selects an injectable tmux CLI cursor source when TMUX_PANE is set. `packages/tui/src/tmux-cursor-query.ts` accepts only two matching pane-relative numeric readings at least 10 ms apart within the existing 750 ms total budget. The private query is still written; its replies cannot override the tmux source.

### Why

- `packages/tui/src/terminal.ts`: tmux 3.7b swallows private DECXCPR, leaving fresh short frames unclickable. Errors, malformed output, movement and timeout still leave placement unknown; timeout remains restart-only recovery.

### Why an extension could not handle it

- `packages/tui/src/terminal.ts` owns the cursor broker and renderer calibration lifecycle, below extension input handling. Bare CPR remains forbidden.

### Expected merge conflict zones

- `packages/tui/src/terminal.ts`: constructor options, pending query state, issue/settlement and private-response interception. Outside tmux the private protocol bytes are unchanged. The existing large terminal module is not refactored; the new source is below 250 pure LOC.

## 2026-09-13 - Private cursor calibration and external-output recovery

### What changed

- `packages/tui/src/terminal.ts`: adds the private DECXCPR broker, two/three-parameter response interception, shared in-flight promises, bounded timeout, late-fragment discard, and non-suppressing external-write observation. A timed-out broker stays fail-closed until restart because CPR has no request identifiers.
- `packages/tui/src/tui.ts`: calibrates short frames against a matching committed placement/cursor snapshot and invalidates placement on external stdout/stderr writes. The pending-wrap CPR column just beyond the right margin is accepted.
- `packages/tui/src/tui-main-screen.ts`: after external output, appends a fresh working frame before recalibration rather than guessing the old frame position from a moved cursor. Existing output and scrollback are not cleared.
- `packages/tui/src/index.ts`: exports the cursor-position result type; custom terminals may omit the optional query/observation methods.

### Why

- `packages/tui/src/terminal.ts` and `packages/tui/src/index.ts`: private replies avoid collisions with modified function keys, while custom terminal implementations remain usable without CPR support.
- `packages/tui/src/tui.ts` and `packages/tui/src/tui-main-screen.ts`: real-PTY QA showed that recalibrating an unchanged old frame after a stderr newline mapped a blank row onto an option. A fresh committed frame is necessary before its cursor can identify its origin.

### Why an extension could not handle it

- `packages/tui/src/terminal.ts`, `packages/tui/src/tui.ts`, `packages/tui/src/tui-main-screen.ts`, and `packages/tui/src/index.ts`: terminal negotiation, write ownership, hardware cursor snapshots, and committed renderer geometry are below extension APIs.

### Expected merge conflict zones

- `packages/tui/src/terminal.ts`: keyboard-negotiation interception, stdout guard, stderr observer, and lifecycle cleanup.
- `packages/tui/src/tui.ts`: additive calibration members and stop cleanup; no terminal-input handler changes.
- `packages/tui/src/tui-main-screen.ts`: fork-owned post-output append recovery and committed-frame calibration.
- `packages/tui/src/index.ts`: terminal result-type exports.

## 2026-09-13 - Regular-mode scoped click dispatch

### What changed

- `packages/tui/src/tui-main-screen.ts`: consumes mouse input before extension listeners, enables click-only tracking for leases on supported terminals, and dispatches same-cell clicks against committed component and overlay geometry.
- `packages/tui/src/tui.ts`: exposes mounted mouse-layout roots to the fork-owned main-screen renderer. No terminal input handler changes.

### Why

- `packages/tui/src/tui-main-screen.ts`: stale mouse reports must never reach the editor or extension input listeners; layout changes must cancel gestures rather than activate a replaced control.
- `packages/tui/src/tui.ts`: overlay identity participates in the same committed-layout check as root component identity.

### Why an extension could not handle it

- `packages/tui/src/tui-main-screen.ts` and `packages/tui/src/tui.ts`: the renderer owns terminal capture, input ordering, overlays, and committed hit geometry.

### Expected merge conflict zones

- `packages/tui/src/tui-main-screen.ts`: fork-owned dispatch and tracking lifecycle.
- `packages/tui/src/tui.ts`: additive protected mouse-layout root accessor only.

## 2026-09-13 - Lease intent and fail-closed mouse geometry

### What changed

- `packages/tui/src/tui.ts`: adds idempotent capture leases, lifecycle blockers, placement epochs, and committed-frame anchors; unknown, stale, resized, and image-bearing frames cannot resolve mouse rows.

### Why

- `packages/tui/src/tui.ts`: inline clicks need reliable frame placement without changing renderer defaults or taking permanent terminal ownership.

### Why an extension could not handle it

- `packages/tui/src/tui.ts`: committed frame geometry, hardware cursor placement, and renderer lifecycle are private renderer state.

### Expected merge conflict zones

- `packages/tui/src/tui.ts`: one fullRender hook, resize/replay/insert-scroll/multiplexer epoch increments, and stop bookkeeping. Terminal input routing is untouched.

## 2026-09-13 - Share mouse protocol parsing and retain owned fragments

### What changed

- `packages/tui/src/tui-alt-screen.ts`: four helper bodies delegate to `mouse-input.ts`; fullscreen selection, scrolling, search, and tracking bytes remain unchanged.
- `packages/tui/src/index.ts`: exports the shared parser, protocol constants, and click synthesizer.
- `packages/tui/src/stdin-buffer.ts`: retains incomplete owned SGR reports for at most 750 ms and 64 characters, discarding expired tails through a CSI terminator rather than leaking them into keyboard handling. A new escape boundary resynchronizes without stripping the next report's CSI prefix (pinned by an additional assertion-based RED/GREEN during final review).

### Why

- `packages/tui/src/tui-alt-screen.ts` and `packages/tui/src/index.ts`: regular-mode consumers need the same zero-based mouse protocol contract without duplicating private parsing.
- `packages/tui/src/stdin-buffer.ts`: timeout-flushed mouse fragments previously exposed protocol tails as typed text.

### Why an extension could not handle it

- `packages/tui/src/tui-alt-screen.ts`, `packages/tui/src/index.ts`, and `packages/tui/src/stdin-buffer.ts`: protocol framing and renderer-private helper ownership precede extension input dispatch.

### Expected merge conflict zones

- `packages/tui/src/tui-alt-screen.ts`: helper delegations and one import; selection, scrollbar, and search logic are untouched.
- `packages/tui/src/index.ts`: mouse exports.
- `packages/tui/src/stdin-buffer.ts`: owned-fragment buffering and timeout flush.

## 2026-09-12 - Carry-forwards from the upstream v0.85.x sync

### What changed

- `packages/tui/src/latex.ts` stays deleted; upstream f0592205f's seven relational-algebra join symbols now live in `packages/tui/src/components/latex.ts`, pinned by `test/components-latex-relations.test.ts`.
- `packages/tui/src/tui.ts` keeps `PI_DEBUG_REDRAW` and the `pi-debug.log` filename instead of upstream c505f4c19's `PI_TUI_DEBUG_REDRAW` / `pi-tui-debug.log` rename.
- `packages/tui/src/tui.ts` (`TuiBase.logDirectory`) keeps its `~/.senpi/agent` default, so over-wide crash dumps stay at `<home>/.senpi/agent/senpi-crash.log`; upstream's `os.tmpdir()` fallback when no log directory is supplied is not adopted.
- `packages/tui/src/components/loader.ts` gains upstream's protected `getRenderedIndicator()` hook on top of the fork message/indicator formatters.

### Why

- The fork's debug and crash artifacts are documented under the `senpi` names and read by the QA harness; renaming them would break existing evidence tooling for no user benefit. The LaTeX symbol table belongs with the living component module.

### Why an extension could not handle it

- Renderer logging paths, crash dumps, and component internals are not reachable from extensions.

### Expected merge conflict zones

- `src/tui.ts` env-var and log-filename constants, `components/latex.ts` symbol tables, and `components/loader.ts` render hooks.

## 2026-09-11 - Keep dollar skill hints active across multiline drafts

### What changed

- `packages/tui/src/dollar-invocation-autocomplete.ts`: dollar skill lookup no longer rejects nonzero logical editor lines, so multiline drafts and queued message composition can request the same filtered skill suggestions.
- `packages/tui/test/autocomplete-dollar.test.ts` and `packages/tui/test/editor-dollar-autocomplete.test.ts`: cover later-line provider lookup and paste/follow-up typing through the real Editor surface.

### Why

- The editor remains active while a response is streaming and while follow-up text is queued. A pasted or multiline draft can place the cursor on a later logical line, and the previous line-zero-only guard silently suppressed the skill picker there.

### Why an extension could not handle it

- Logical cursor routing and autocomplete request admission are owned by the standalone TUI Editor/provider path below the interactive extension API.

### Expected merge conflict zones

- LOW: `packages/tui/src/dollar-invocation-autocomplete.ts` context gate and the focused dollar/editor tests.

## 2026-09-11 - Offer skill hints for valid dollar tokens in prompt text

### What changed

- `packages/tui/src/dollar-invocation-autocomplete.ts`: dollar invocation lookup now resolves the token at the cursor after ordinary prompt text, while rejecting common shell variables and positional parameters before consulting the skill catalog. Existing leading skill chaining and trailing-space insertion remain unchanged.
- `packages/tui/test/autocomplete.test.ts`: adds provider coverage for the mid-line skill hint and canonical `$skill` insertion.

### Why

- The Codex-style skill picker should appear when a user types `$` in a valid prompt token, not only when the line consists entirely of a leading dollar invocation. Shell-like forms such as `$HOME` and `$1` must remain literal.

### Why an extension could not handle it

- Dollar token extraction and completion arbitration run inside the standalone TUI autocomplete provider before interactive-mode extensions receive the editor event.

### Expected merge conflict zones

- LOW: `packages/tui/src/dollar-invocation-autocomplete.ts` around token extraction and shell-variable classification.

## 2026-09-10 - Use native TypeScript builds for omob performance

### What changed

- packages/tui/package.json: build uses tsgo for the emitted workspace build.

### Why

- The native compiler reduces omob build time without changing runtime JavaScript.

### Why this lives in the fork

- The package build manifest owns the compiler used by the fork's release pipeline.

### Expected merge conflict zones

- The `build` script in packages/tui/package.json.

## 2026-09-04 - Port upstream terminal capability overrides

### What changed

- `packages/tui/src/terminal-image.ts`: adds an environment-based capability detection path (`detectCapabilitiesFromEnvironment` with a tmux client-termfeatures hyperlink probe, per-terminal classification including Zed, and conservative defaults for unknown terminals) used when the tmux probes are unavailable, honors the `PI_HYPERLINKS`, `PI_IMAGE_PROTOCOL`, and `PI_TRUE_COLOR` overrides, and merges stored overrides in `getCapabilities`; `setCapabilityOverrides` replaces the overrides and resets the cache (upstream e86823096 #8665 and 649214477 #8828).
- `packages/tui/src/index.ts`: exports `setCapabilityOverrides`.

### Why

- Auto-detection misfires on unknown, multiplexed, or non-queried terminals; explicit overrides give users and branded distributions (the fork bridges the `SENPI_*` names through settings) a deterministic way to force hyperlink, image-protocol, and truecolor behavior.

### Why an extension could not handle it

- Capability detection and caching run inside the TUI package before components render; no extension seam sits between environment detection and the cached capabilities.

### Expected merge conflict zones

- MEDIUM: `packages/tui/src/terminal-image.ts` detection, environment fallback, and override merging; LOW: `packages/tui/src/index.ts` export list.

## 2026-09-04 - Wrap the SIGWINCH self-signal

### What changed

- `packages/tui/src/terminal.ts`: `refreshTerminalDimensions` wraps the self-directed SIGWINCH in a try/catch that skips the refresh on failure, and `ProcessTerminal.start` uses it, so environments whose seccomp or LSM policies deny `kill` for the process no longer crash startup (upstream 605a1b038, #8898).

### Why

- The dimensions refresh after suspend/resume is best-effort; a policy-restricted signal threw during terminal start and aborted the whole TUI for a purely cosmetic refresh.

### Why an extension could not handle it

- The signal is sent from `ProcessTerminal` construction, below every extension hook.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` `refreshTerminalDimensions` and its call site in `ProcessTerminal.start`.

## 2026-09-04 - Order nested autocomplete results deterministically

### What changed

- `packages/tui/src/autocomplete.ts`: fuzzy file completion merges a depth-1 listing of the base directory ahead of the recursive fd results (deduplicated), `walkDirectoryWithFd` accepts a `maxDepth`, and equal-score results tie-break by shallower depth, then shorter path, then locale order (upstream b37ebb7f2, #8669).

### Why

- Nested results previously interleaved unpredictably when scores tied; shallow matches first mirrors shell completion expectations and makes the ordering deterministic.

### Why an extension could not handle it

- The fd-backed provider internals score and order suggestions inside the TUI package.

### Expected merge conflict zones

- LOW: `packages/tui/src/autocomplete.ts` suggestion merge and sort comparators.

## 2026-09-04 - Fullscreen selection word joining and copy-on-select control

### What changed

- `packages/tui/src/tui-alt-screen.ts`: adds a `copyOnSelect` option (default true) with getter and setter, gates mouse-release auto-copy on it, joins slash and hyphen word segments during selection so paths and kebab-case tokens stay whole, and factors out `getActiveSelectionText`, `copyActiveSelectionToClipboard`, and `hasActiveSelection` for keyboard-driven copy (upstream 4e4949299 #8731 and 1ac6128e6 #8676).

### Why

- Fullscreen mode owns mouse selection, so it must mirror terminal word-selection behavior itself, and hosting modes need a seam to disable auto-copy and drive copying from a keybinding instead.

### Why an extension could not handle it

- Alt-screen viewport mouse handling and clipboard writes are TUI-internal.

### Expected merge conflict zones

- MEDIUM: `packages/tui/src/tui-alt-screen.ts` word-selection joining and the mouse-release copy path.

## 2026-08-29 - Preserve upstream terminal input fixes

### What changed

- `packages/tui/src/components/editor.ts` and `packages/tui/src/terminal.ts` retain the current upstream terminal input behavior after synchronizing main.

### Why

- The PR merge must preserve both the upstream terminal changes and the callback lifecycle repair.

### Why an extension could not handle it

- Terminal input normalization and editor dispatch are owned by the TUI runtime.

### Expected merge conflict zones

- `packages/tui/src/components/editor.ts` and `packages/tui/src/terminal.ts`.

## Warp on WSL LF is normalized to Shift+Enter (2026-08-24)

### What changed

- `packages/tui/src/components/editor.ts` applies the existing CSI-u Shift+Enter sequence to a
  standalone LF only while the multiline editor handles it. `ProcessTerminal` forwards raw input,
  so single-line inputs and selectors keep their existing Enter behavior. The conversion is limited
  to Linux sessions where both Warp and non-empty WSL markers are present; plain CR Enter,
  non-Warp terminals, non-WSL sessions, SSH/multiplexer sessions, and bracketed paste payloads keep
  their existing input bytes.
- `packages/tui/src/mux.ts`: `isMultiplexerSession()` accepts an optional environment so terminal
  normalization reuses the shared tmux, GNU Screen, and Zellij detection without process-global test setup.
- `packages/tui/test/terminal.test.ts`: focused coverage proves both supported Warp/WSL environment
  markers, hardened platform/marker boundaries, and raw forwarding for non-editor consumers.

### Why

- Warp documents that its terminal sends Shift+Enter as LF (`0x0a`). In Senpi's legacy keyboard path,
  that byte must also remain recognizable as Enter for terminals that send LF for plain Enter, so the
  editor's submit binding wins before the Ctrl+J/newline binding. Normalizing only direct local
  Warp-on-WSL sessions restores an unambiguous Shift+Enter identity while Warp's plain CR Enter
  continues to submit. SSH and multiplexer sessions are excluded because their active client terminal
  can differ from the inherited process environment. The editor-only boundary prevents this
  compatibility workaround from changing submission semantics for other focused TUI components.
- See [Warp #13782](https://github.com/warpdotdev/Warp/issues/13782) for the terminal byte behavior.

### Why an extension could not handle it

- Coding-agent extensions can transform raw input through `onTerminalInput`, but that hook cannot
  correct the shared `ProcessTerminal` semantics for other TUI consumers or guarantee the default
  behavior without optional extension loading. The terminal layer is the single cross-consumer seam.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` at `forwardInputSequence()` and its normalization helpers,
  `packages/tui/src/mux.ts` at shared multiplexer detection, and `packages/tui/test/terminal.test.ts`
  beside the existing native Shift+Enter normalization coverage.
## 2026-08-27 - Preserve Windows Terminal scrollback during resize redraws

### What changed

- `packages/tui/src/tui.ts`: Windows full redraws continue to clear and repaint the visible screen, but no longer emit `ESC[3J`, which deletes the user's terminal scrollback buffer on ConPTY. Non-Windows non-multiplexer redraws retain their existing scrollback-clearing behavior.

### Why

- Windows Terminal's ConPTY resize and focus transitions can trigger a full redraw outside a multiplexer. Clearing scrollback is destructive and makes prior session output unrecoverable when the user returns to the terminal window.

### Why this lives in the fork

- The platform-specific redraw guard belongs in the TUI renderer's `fullRender()` path, where screen clearing and scrollback deletion are emitted together.

### Expected merge conflict zones

- LOW: `packages/tui/src/tui.ts` around `TuiBase.doRender()` and the `fullRender()` scrollback-clear guard.
- LOW: `packages/tui/test/mux-scrollback.test.ts` around resize scrollback emission assertions.

## Dead-terminal detection reads Bun's errno-in-message shape (2026-08-26)

### What changed

- `packages/tui/src/terminal.ts`: `isDeadTerminalError()` gains a third, last-resort branch that parses a
  trailing `errno: <n>` out of the error message. It fires only when that number is a dead-terminal errno
  that is stable across darwin and linux — `EIO` (5) and `EPIPE` (32). `ENOTCONN` is deliberately left out of
  the numeric set because its value differs per platform (57 on darwin, 107 on linux). The existing string
  `code` and numeric `errno` branches are unchanged and still win first, and any error that matches none of
  the three branches still propagates out of `ProcessTerminal.stop()`.
- `test/terminal.test.ts` pins the real Bun shape (a bare `new Error("setRawMode failed with errno: 5")`
  with neither `code` nor `errno`), the `errno: 32` message form, and two rethrow fences: an unrelated
  `new Error("boom")` and a live-but-unrelated `errno: 22` message.

### Why

- Bun 1.4.0's tty shim throws a plain `Error` for a failed `setRawMode()` ioctl: `code` and `errno` are both
  absent and the number survives only in the message text (verified locally:
  `{"isError":true,"hasCode":false,"hasErrno":false,"msg":"setRawMode failed with errno: 5"}`). The previous
  classifier recognized only the two property shapes, so on a dead SSH/PTY peer the exception escaped
  `ProcessTerminal.stop()` into `Tui.stop()` and `stopInteractiveTui()`, aborting shutdown and hanging the
  session with `error: setRawMode failed with errno: 5`.

### Why this lives in the fork

- Raw-mode ownership and teardown are private `ProcessTerminal` lifecycle responsibilities running inside the
  shutdown path. No extension surface sits between the saved raw-mode state and the stdin ioctl, so the
  classification has to happen where the throw occurs.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` around the dead-terminal errno constants and the `isDeadTerminalError()`
  body.
- LOW: `packages/tui/test/terminal.test.ts` around the `ProcessTerminal stop` suite.

## 2026-08-26 - Guard stdin EIO when the controlling terminal detaches

### What changed

- `packages/tui/src/terminal.ts` arms a `process.stdin` "error" guard from `ProcessTerminal.start()` until a 250ms grace window after `stop()`: a vanished or re-backgrounded controlling terminal fails the next stdin read with EIO, and without a listener the EventEmitter rethrew it as an uncaught exception that killed the agent process. The classifier owns EIO only — Node's `code: "EIO"` and Bun's raw `errno: 5`/`-5` shapes — and every other stdin error keeps its default EventEmitter propagation. EIO is swallowed without pausing the stream, so a pgrp that regains the tty foreground keeps accepting input.

### Why

- When omo's launcher chain dies (e.g. external SIGTERM), the orphaned engine's pending stdin read on the now-background tty fails with EIO and crashed the process through `uncaughtException` ("exiting due to uncaughtException: EIO read"). The same hazard was fixed upstream-style in gajae #3758; this port adapts it to the fork's `ProcessTerminal` and adds the numeric-errno shape from the shutdown-time classifier.

### Why this lives in the fork

- The crash topology (launcher chain + orphaned engine) and the Bun runtime shim are fork-owned; the fork's terminal lifecycle differs from upstream's.

### Expected merge conflict zones

- `ProcessTerminal.start()`/`stop()` in `packages/tui/src/terminal.ts` during upstream syncs.

## TUI runtime re-diverges from upstream dcd4619 (2026-08-25)

### What changed

- `packages/tui/src/components/markdown.ts` keeps the fork LaTeX pipeline (`latex_block` /
  `latex_inline` / `latex_literal` token kinds, `latexToUnicode`, formula length caps, and
  word-boundary guards) on top of upstream's renderer.
- `packages/tui/src/terminal.ts` keeps dead-terminal detection (EIO/EPIPE/ENOTCONN plus Bun's raw
  errno-5 macOS tty shim) and the `PI_TUI_KEYBOARD_PROTOCOL` enhancement gate.

### Why

These are fork-owned product surfaces (senpi branding, provider wire behavior, fork runtime features) that upstream does not carry; the sync must re-assert them on top of upstream's tree.

### Why this lives in the fork

The divergence lives in core wiring, package identity, or build plumbing that executes before any extension loads, so no extension hook can express it.

### Expected merge conflict zones

- The token-scanner section of `packages/tui/src/components/markdown.ts` and the raw-mode setup in
  `packages/tui/src/terminal.ts`.

## Alt-screen Kitty teardown keeps its disambiguated helper name after the 59a71b23 sync (2026-08-19)

### What changed

- `packages/tui/src/tui-alt-screen.ts`: re-diverges from upstream `59a71b235d` by exactly one
  identifier. The private teardown helper stays `deleteAltScreenKittyImages()` (upstream calls it
  `deleteKittyImages()`), and both call sites keep the fork name: the `stop()` synchronized-output
  teardown sequence and the full-clear branch that falls back to it when no Kitty placements were
  uploaded. The emitted escape bytes are byte-identical to upstream in every branch.

### Why

- The fork's alt-screen class shares a file-scope namespace with the module-level Kitty helpers
  imported from `terminal-image.ts` (`deleteAllKittyImages`, `deleteAllKittyPlacements`). The
  alt-screen-scoped name states which of the two deletion semantics the method wraps, so a reader
  resolving the full-clear branch does not have to check whether `deleteKittyImages` is the imported
  protocol helper or the class method that gates it on `imageProtocol === "kitty"`.

### Why an extension could not handle it

- `TuiAltScreen` teardown and its full-clear frame construction are private renderer internals that
  emit terminal bytes directly; no extension surface exists between the class and the terminal.

### Expected merge conflict zones

- LOW: `packages/tui/src/tui-alt-screen.ts` — the `stop()` teardown write, the private helper
  declaration, and the `clearImages` ternary in the full-clear path. Upstream edits to the same three
  hunks resolve by keeping the fork identifier and taking upstream's byte content.

## Image markers canonicalize on insert/prune and carry owner payloads across undo (2026-08-18)

### What changed

- `packages/tui/src/components/editor.ts`: `insertImageMarker()` renumbers the
  visible markers to canonical 1..k in reading order (via
  `ImageMarkerRegistry.canonicalize`, previously dead code) and returns the
  marker's FINAL canonical id instead of the insertion counter; `setText()`
  canonicalizes after pruning so a surviving high id displays as `[Image #1]`;
  `EditorSnapshot` carries an opaque `attachmentState` captured through the new
  owner hooks and `undo()` restores it BEFORE firing the marker-order
  notification; cursor position is preserved across the renumbering rewrite.
- `packages/tui/src/editor-component.ts`: new optional paired
  `snapshotAttachmentState`/`restoreAttachmentState` contract next to
  `onImageMarkersChanged`, documented together with the tightened
  `insertImageMarker` id semantics.
- Regression coverage: `test/editor-image-marker.test.ts` pins out-of-order
  insert canonicalization, post-prune renumbering, and multi-marker
  delete+undo payload restoration.

### Why

- The insertion counter only produces reading-order numbers when the cursor
  sits after every existing marker, so pasting in front of one displayed
  `[Image #2][Image #1]`; the owner's reconcile-by-position then mispaired or
  destroyed payloads. Undo restored marker text and registry ids but the
  payloads live with the owner, so a delete+undo permanently lost the deleted
  marker's image.

### Why an extension could not handle it

- The marker registry, undo stack, and the id semantics of
  `insertImageMarker` are `Editor` internals below the component contract;
  extensions cannot renumber marker text or hook the undo pop.

### Expected merge conflict zones

- MEDIUM: `insertImageMarker()` and the undo snapshot/restore block in
  `packages/tui/src/components/editor.ts`.
- LOW: the image-marker section of `packages/tui/src/editor-component.ts`.

## Repository-wide changes.md audit backfill for renderer, terminal, and component surfaces (2026-08-17)

### What changed

- Backfill from the repository-wide changes.md audit (pin `914cf147`, tag v0.84.2): this entry names every upstream-owned TUI production path that still diverges from the pinned upstream tree, so the next upstream sync can resolve each file's fork intent. Behavioral history for most paths lives in the dated sections of this file; the entries added by this backfill carry the rest.
- Renderer core: `packages/tui/src/tui.ts` holds the fork's differential renderer in `TuiBase` — synchronized autowrap-guarded frames, viewport-bounded normalize/diff, scrollback replay, the insert-scroll fast path, the configurable render fps cap, over-wide containment, the component `dispose()` contract, and mode-gated tmux focus routing (see the focus-routing entry below plus the 2026-08-14, 2026-07-31, 2026-07-04, 2026-07-03, and 2026-07-02 sections). `packages/tui/src/tui-main-screen.ts` is reduced to a thin main-screen subclass that owns render-state capture/restore; `packages/tui/src/tui-alt-screen.ts` differs from the pin only by the `deleteAltScreenKittyImages()` teardown rename (its focus, clipboard, and mouse-release behavior is upstream v0.84.2 parity, delivered by PR #892).
- Terminal I/O: `packages/tui/src/terminal.ts` (external stdout guard while started, control-stripped OSC 0 titles, best-effort raw-mode restoration on dead terminals), `packages/tui/src/stdin-buffer.ts` (stateful UTF-8 reassembly of split multibyte chunks), and `packages/tui/src/terminal-image.ts` (Kitty graphics through tmux allow-passthrough, Unicode placeholder placement, tmux-reported cell dimensions).
- Components and primitives: `packages/tui/src/components/box.ts` (disposal contract), `packages/tui/src/components/editor.ts` (paste-marker registry with provenance, atomic cursor discipline, autocomplete trigger characters), `packages/tui/src/components/image.ts` (per-row Kitty placeholder lines), `packages/tui/src/components/loader.ts` (`messageFormatter` animation plus `dispose()`), `packages/tui/src/components/markdown.ts` (LaTeX tokenizers and the bounded highlight cache), `packages/tui/src/components/select-list.ts` (the `renderRow` theme composer), `packages/tui/src/autocomplete.ts` (mixed `$`/`/` invocation picker and skill-namespace filtering), `packages/tui/src/editor-component.ts` (the paired paste-state API), `packages/tui/src/fuzzy.ts` (hot-path scoring and alphanumeric swap variants), `packages/tui/src/utils.ts` (two-generation width cache, terminal-output normalization, the `coalesceAdjacentSgr` utility), and `packages/tui/src/index.ts` (the fork export surface: paste markers, select-list row types, tmux helpers, markdown cache controls).
- `packages/tui/src/latex.ts` is the upstream LaTeX module path, deleted in this fork: the converter was rewritten dependency-free and relocated to `packages/tui/src/components/latex.ts` (see the relocation entry below).

### Why

- Merges resolve tracker files to `ours`, so every divergent upstream-owned path needs an entry in its exact nearest tracker that names it; without this inventory the divergence is invisible to the audit and to the next sync.

### Why an extension could not handle it

- These paths are the renderer, terminal-protocol, and primitive layer itself: frame bytes, stdin framing, capability probes, paste registries, and package exports sit below the extension API that would otherwise carry such behavior.

### Expected merge conflict zones

- HIGH: `packages/tui/src/tui.ts` (`TuiBase` render paths, scheduler, dispose, focus routing) and `packages/tui/src/tui-main-screen.ts` (the thin-subclass split itself).
- MEDIUM: `packages/tui/src/components/editor.ts`, `packages/tui/src/components/markdown.ts`, `packages/tui/src/terminal-image.ts`, `packages/tui/src/terminal.ts`, and `packages/tui/src/utils.ts`.
- LOW: `packages/tui/src/components/box.ts`, `packages/tui/src/components/image.ts`, `packages/tui/src/components/loader.ts`, `packages/tui/src/components/select-list.ts`, `packages/tui/src/autocomplete.ts`, `packages/tui/src/editor-component.ts`, `packages/tui/src/fuzzy.ts`, `packages/tui/src/stdin-buffer.ts`, `packages/tui/src/tui-alt-screen.ts`, and the `packages/tui/src/index.ts` export lists; `packages/tui/src/latex.ts` is a whole-file deletion to reconcile against `packages/tui/src/components/latex.ts`.

## Component-tree disposal bounds long-session cleanup (2026-08-17)

Landed 2026-06-17 (commit 4f6749bb7).

### What changed

- `packages/tui/src/tui.ts`: `Component` declares optional `dispose?()` and `Container` implements tree-wide disposal — `dispose()` runs once (guarded by a `disposed` flag), `clear()` disposes the children it removes, `removeChild()` disposes the removed child, and `detachAll()` detaches without disposing for callers that reuse components.
- `packages/tui/src/components/box.ts`: the same contract locally — `clear()` and `removeChild()` dispose affected children, `dispose()` is idempotent, and `detachAll()` preserves the previous non-disposing clear semantics for cache-preserving reuse.
- `packages/tui/src/components/loader.ts`: `dispose()` stops the animation timer so a disposed loader cannot keep ticking.
- `packages/tui/src/components/markdown.ts`: the module-level syntax-highlight cache is bounded with insertion accounting, and `clearRenderCache()` plus highlight call counters are exported through `packages/tui/src/index.ts` for teardown and tests.
- Coverage: `packages/tui/test/component-dispose.test.ts` and `packages/tui/test/markdown-highlight.test.ts`.

### Why

- Resumed multi-thousand-entry sessions replace whole component subtrees; without a disposal contract, stale animation timers and unbounded module-level highlight caches accumulate for the process lifetime.

### Why an extension could not handle it

- Component lifecycle and module-level caches are TUI internals; extensions compose components but cannot inject tree-wide teardown or clear renderer-owned caches.

### Expected merge conflict zones

- LOW: the disposal methods in `packages/tui/src/components/box.ts` and `packages/tui/src/components/loader.ts`.
- MEDIUM: `packages/tui/src/components/markdown.ts` cache accounting; LOW: its `packages/tui/src/index.ts` re-exports.
- LOW: the `Container` method block in `packages/tui/src/tui.ts`.

## SelectList theme renderRow composer (2026-08-17)

Landed 2026-07-26 (commit 8abee395c).

### What changed

- `packages/tui/src/components/select-list.ts`: `SelectListTheme` gains optional `renderRow`, a composer receiving decomposed `SelectListRowParts` — selection prefix (with `selectedPrefix` already applied), truncated primary, column-aligned description, and selection state — and taking over row composition. Without a composer, rendering funnels through one legacy branch that reproduces the previous composition operand-for-operand; the previously dead `selectedPrefix` callback is now honored for selected prefixes.
- `packages/tui/src/components/editor.ts`: threads the composer through the existing theme plumbing without widening the public editor API.
- `packages/tui/src/index.ts` exports `SelectListRenderRow` and `SelectListRowParts`.
- Coverage: `packages/tui/test/select-list-render-row.test.ts`, `packages/tui/test/select-list-characterization.test.ts` (byte-identical legacy output including truncation suffixes, column math, CJK widths, and the narrow-width path), and `packages/tui/test/editor-render-row.test.ts`.

### Why

- Row composition was hard-coded (prefix, primary, and description wrapped in one `selectedText()` call), which made it impossible to color a slash-command prefix independently of the selected-row background — the requirement the grok chrome's colored slash menu brought in.

### Why an extension could not handle it

- SelectList is the shared selector primitive consumed by editors and dialogs before any coding-agent extension UI hook runs; only the library can expose row decomposition.

### Expected merge conflict zones

- MEDIUM: `packages/tui/src/components/select-list.ts` around `composeRow()` and the theme interface.
- LOW: the theme plumbing in `packages/tui/src/components/editor.ts` and the `packages/tui/src/index.ts` export list.

## Fuzzy matcher hot path and alphanumeric swap variants (2026-08-17)

Landed 2026-06-08 (commit af0ab07a0).

### What changed

- `packages/tui/src/fuzzy.ts`: `fuzzyMatch` scoring moved from a per-call closure into a top-level `scoreMatch`, and the per-character regex word-boundary test became char-code classification (`isWordBoundaryPrefix`). The whole-token letter/digit swap regex is generalized into `buildAlphanumericSwapQueries()`: every adjacent letter/digit transposition plus whole-token swaps, each scored with the flat `ALPHANUMERIC_SWAP_PENALTY` (5), best matching variant wins — so queries like `gpt5a` match `gpt-a5`.
- Exact-match priority and slash-separated filter tokens are upstream v0.84.2 behavior (in the pin) and are not fork deltas.
- Coverage: `packages/tui/test/fuzzy.test.ts` pins the adjacent-swap case.

### Why

- Selector filtering runs on every keystroke against large model registries; the closure allocation and per-character regex dominated the hot path, and single transposed alphanumerics previously failed to match.

### Why an extension could not handle it

- `fuzzyFilter` is the ranking primitive inside the shared autocomplete and selector stack; extensions receive filtered lists and cannot replace the matcher.

### Expected merge conflict zones

- MEDIUM: scoring and swap-variant construction in `packages/tui/src/fuzzy.ts`; upstream edits to the same functions will conflict textually.

## LaTeX converter relocated under components (2026-08-17)

Landed 2026-07-29 (commit 5655c1cd8).

### What changed

- `packages/tui/src/latex.ts` — the upstream-owned module path — no longer exists in this fork. The LaTeX converter was rewritten as the dependency-free, budgeted parser described in the 2026-07-29 "Native Unicode LaTeX in Markdown conversations" section and lives at `packages/tui/src/components/latex.ts`, beside its only consumer, the Markdown tokenizers in `packages/tui/src/components/markdown.ts`.
- `packages/tui/src/index.ts` no longer re-exports `renderLatex` from the old path; conversion is internal to the Markdown component (the paste-marker exports took that slot).

### Why

- The fork's converter is a deliberate rewrite (bounded nesting budgets, balanced parsing, fallback to literal text), not an edit of upstream's module. Keeping it beside its consumer matches the package layout, and recording the deleted upstream path maps the next sync's deletion to this entry instead of resurrecting upstream's module at `packages/tui/src/latex.ts`.

### Why an extension could not handle it

- Math tokenization happens inside the Markdown component before extension-facing UI hooks; consistent rendering across every Markdown consumer requires the parser seam.

### Expected merge conflict zones

- The deleted `packages/tui/src/latex.ts` is a whole-file divergence: an upstream sync touching it must reconcile against `packages/tui/src/components/latex.ts`. LOW: the `packages/tui/src/index.ts` export slot.

## Fullscreen focus routing and the PR #892 v0.84.2 sync repairs (2026-08-17)

Landed 2026-08-16 (commit 03f46f57e, shipped in PR #892).

### What changed

- `packages/tui/src/tui.ts`: `TuiBase.handleTerminalInput()` consumes tmux focus events only when `mode !== "fullscreen"`. Fullscreen renderers own focus events so they can clear exactly an active drag selection without forcing idle or completed-selection repaints; the main screen still refreshes terminal capabilities when focus returns to a multiplexer pane.
- PR #892 (merge/upstream-20260816) delivered upstream v0.84.2, whose focus behaviors — skipping repaints of idle fullscreen sessions on focus loss, giving focused fullscreen overlays wheel and viewport keys, and fullscreen transcript search — previously failed here because the fork's `TuiBase` focus interception forced a redraw before the alt-screen selection logic ran. The routing above is the fork-side repair; `b25d5bdeb` realigned the upstream assertions with fork branding.
- The upstream focus-loss tests carried by that sync (`packages/tui/test/tui-alt-screen.test.ts`) now run against the fork renderer.

### Why

- Three upstream focus-loss behaviors failed after the v0.84.2 merge until fork-side focus consumption was scoped to the main screen; without this entry the next sync would re-break or silently drop the repair.

### Why an extension could not handle it

- Focus events are consumed inside the renderer's input path before any component or extension sees the bytes.

### Expected merge conflict zones

- MEDIUM: the `handleTerminalInput()` focus branch in `packages/tui/src/tui.ts`. LOW: `packages/tui/src/index.ts` import ordering.

## Selection copy routes through the host clipboard (2026-08-17)

### What changed

- `packages/tui/src/tui-alt-screen.ts` carries upstream v0.84.2's selection-copy behavior (upstream issue #8110, delivered here by the PR #892 sync): copying an alt-screen selection writes through the host-clipboard seam that interactive mode wires on its side. The fork tree matches the pin for this behavior.
- The residual fork delta in this file is the teardown rename `deleteAltScreenKittyImages()`, which keeps alt-screen image teardown distinct from the shared kitty deletion helpers.

### Why

- Recorded so the next upstream sync treats the clipboard path as upstream-owned parity rather than a fork delta to re-port, and so the audit's divergence for this file is attributed to the rename.

### Why an extension could not handle it

- Selection copy executes inside the fullscreen renderer's mouse/selection handler; no extension seam intercepts terminal mouse bytes.

### Expected merge conflict zones

- LOW: the `deleteAltScreenKittyImages()` rename sites; the clipboard path itself is upstream-owned.

## Generic SGR mouse releases finish selection (2026-08-17)

### What changed

- `packages/tui/src/tui-alt-screen.ts` carries upstream v0.84.2's generic SGR mouse-release handling (upstream issue #7963, delivered by the PR #892 sync): `handleSelectionMouseEvent` accepts release events reporting the no-button code (`button === 3`) in addition to button 0, so a release that does not name a drag button still completes selection instead of being dropped.

### Why

- Recorded for sync parity like the host-clipboard entry: the behavior is upstream-owned and at pin parity here, and the file's only fork divergence remains the teardown rename.

### Why an extension could not handle it

- SGR mouse parsing and selection state are private to the fullscreen renderer's input path.

### Expected merge conflict zones

- LOW: the release guard in `handleSelectionMouseEvent`; upstream-owned otherwise.

## 2026-08-16: add a prompt-leading mixed dollar invocation picker ([PR #909](https://github.com/code-yeongyu/senpi/pull/909))

### What changed

- `CombinedAutocompleteProvider` recognizes a prompt-leading `$` run.
- The editor treats `$` as a built-in symbol autocomplete trigger, so the mixed picker opens on real keystrokes
  rather than only through direct provider calls.
- The first `$` token lists canonical `/command` rows before `$skill` rows and filters both with the same query.
- Selecting a command inserts `/name `; selecting a skill inserts `$name `.
- A second leading `$` token reopens only known skills, while inline or unknown-prefix dollar text stays literal.

### Why

- OmO Desktop and Senpi RPC now expose one mixed command/skill surface; the terminal needs the same invocation
  affordance without teaching providers a new `$command` execution syntax.
- Canonical insertion keeps existing slash command dispatch and the shared dollar skill parser authoritative.

### Expected merge conflict zones

- MEDIUM: `autocomplete.ts` trigger ordering and completion replacement.
- LOW: `components/editor.ts` default autocomplete trigger characters.
- LOW: additive `dollar-invocation-autocomplete.ts` and its focused test.

## 2026-08-14: replay above-viewport growth in the viewport-remap branch

### What changed

- When a frame's content grows above the viewport and a visible row also changes (`viewportTop !== prevViewportTop` with `lineCountDelta !== 0`), the renderer now falls back to the canonical `renderScrollbackReplay` / mux dispatch instead of repainting only the visible rows in place.

### Why

- The in-place repaint emitted exactly `height` rows and returned, so rows inserted above the viewport (e.g. Ctrl+O expanding several tool blocks in one frame) never reached terminal scrollback even though `setPreviousLines` marked them painted — leaving mismatched headers and truncated results. The replay path re-emits the full canonical transcript.

### Expected merge conflict zones

- LOW: `tui.ts` the `viewportTop !== prevViewportTop` branch; LOW in `tui-render.test.ts`.

## 2026-08-05: dead-terminal raw-mode restoration is best-effort during shutdown

### What changed

- `packages/tui/src/terminal.ts`: `ProcessTerminal.stop()` still restores the raw-mode state captured by `start()`, but now treats `EIO`, `EPIPE`,
  and `ENOTCONN` from the teardown-time `setRawMode()` call as a dead terminal instead of crashing the exiting CLI.
- The EIO classifier accepts both Node's string `code: "EIO"` shape and Bun's macOS raw positive `errno: 5`
  shape, using numeric errno only when no string code is available.
- The separate coding-agent classifier handles asynchronous stdout/stderr stream `error` events; this numeric fallback
  stays scoped to the synchronous stdin `setRawMode()` ioctl that produced the observed Bun error shape.
- Unexpected raw-mode restoration errors still propagate so shutdown does not hide unrelated defects.
- `test/terminal.test.ts` covers successful restoration, the dead-terminal `EIO` regression, and unexpected-error
  propagation.

### Why

- An SSH or PTY peer can disappear after input draining but before raw-mode restoration. Node/Bun then throws a
  synchronous stdin ioctl error, which bypasses the coding-agent's stdout/stderr error handlers and replaces the
  requested exit with an uncaught `setRawMode failed with errno: 5` stack.

### Why this cannot be expressed externally

- Raw-mode ownership and restoration are private `ProcessTerminal` lifecycle responsibilities. Extensions receive
  neither the saved raw-mode state nor a teardown hook around the stdin ioctl.

### Expected merge conflict zones

- LOW: `packages/tui/src/terminal.ts` around the terminal error classifier and `ProcessTerminal.stop()` raw-mode
  restoration.
- LOW: `packages/tui/test/terminal.test.ts` around lifecycle coverage.

## 2026-07-31: atomic visible-cursor frames for IME and animations

### What changed

- Cursor restoration and visibility bytes now stay inside each synchronized
  render frame instead of being written after `FRAME_END`.
- The editor stops drawing its inverse-video fake cursor when the hardware
  cursor is visible; it still emits `CURSOR_MARKER` for IME placement.
- The renderer also removes a colocated inverse-video cursor after
  `CURSOR_MARKER`, covering focused single-line `Input` consumers and both
  inverse-off (`CSI 27 m`) and full-reset (`CSI 0 m`) terminators without
  discarding full-reset semantics.
- Runtime cursor-mode toggles defer visibility changes to the replacement
  frame, and shutdown no longer blanks content beneath a hardware cursor.

### Why

- With `showHardwareCursor: true`, animated Working updates briefly published
  the real cursor on the loader row before a second write returned it to the
  editor, producing rapid flicker.
- The visible hardware cursor and fake cursor were both drawn at the editor
  insertion point, making Korean IME composition look duplicated. The same
  ownership conflict affected search, selector, login, and extension inputs.
- This cannot be implemented as an extension: cursor-marker extraction,
  synchronized-frame boundaries, and final ANSI cursor writes are renderer
  invariants below the extension API.

### Expected merge conflict zones

- HIGH: `tui.ts` synchronized render exits and cursor positioning.
- LOW: `components/editor.ts` cursor rendering.

## 2026-07-31: memoized line normalization and viewport-bounded rendering by default

### What changed

- `tui.ts` reuses `normalizeTerminalOutput` results across frames through a per-instance memo keyed by the raw
  line string. Full normalization passes swap in a fresh map holding only the lines used by the current frame, so
  the memo never outgrows the transcript it mirrors (whose normalized strings it shares by reference). Unchanged
  lines now keep their string identity across frames, which also restores O(1) reference-equality diff compares
  that fresh normalization allocations previously defeated. Image lines keep bypassing normalization unchanged.
- `mux.ts` `viewportRenderEnabled()` now defaults on; `PI_TUI_VIEWPORT_RENDER=0` opts out of viewport-bounded
  normalize+diff and `1` still forces it on. Output byte-equivalence between the bounded and full paths is pinned
  by `test/viewport-render.test.ts` (streaming, offscreen line-count changes, offscreen in-place mutations).
- `scripts/perf-trend-local.sh` pins the two baseline frame-cost lanes to `PI_TUI_VIEWPORT_RENDER=0` so their
  historical meaning (unbounded full pass) survives the default flip.
- `bench/frame-cost.ts` 300-frame p50 on Apple M5 Max, stable components: 100k-line transcript 16.20ms -> 1.97ms
  (new default; 8.2x) and 16.20ms -> 12.34ms with bounding opted out (memo only); 30k lines 4.51ms -> 1.66ms;
  10k lines 2.23ms -> 1.34ms. Emitted bytes per frame stay identical (131) across all lanes.
- Coverage: `test/viewport-render.test.ts` proves the unset-flag default bounds normalization, the opted-out full
  pass renormalizes only new content after the first frame, and byte-identical writes across both paths;
  `test/mux.test.ts` pins the default-on/opt-out switch semantics.

### Why this cannot be expressed externally

The normalize/diff pipeline is private render state inside `TUI.doRender()` (`previousLines`, `previousRawLines`,
viewport offsets). No component or extension seam can deduplicate normalization work or change the bounded-path
default without owning that state.

### Expected merge conflict zones

- MEDIUM: `tui.ts` `normalizeLine()` / `applyLineResets()` bodies and the render-state field block.
- LOW: `mux.ts` `viewportRenderEnabled()`, `test/mux.test.ts`, `test/viewport-render.test.ts`,
  `scripts/perf-trend-local.sh` bench lanes.

## 2026-07-31: Contextual skill slash-command discovery

### What changed

- Bare `/` no longer lists every `skill:<name>` command, and partial `/skill` input exposes one `skill:` namespace hint
  instead of flooding the palette with every child skill.
- `/skill:` and case variants such as `/SKILL:` open the full skill namespace, while `/` followed by a skill's full
  name or leading letters finds matching child skills directly.

### Why

- The shared `skill:` prefix flooded the root slash-command overview and obscured the smaller set of general commands,
  while filtering every child also left `/skill` as a discoverability dead end.

### Why this cannot be expressed externally

The shared autocomplete provider owns slash-command filtering before coding-agent extensions receive input, so an
extension cannot change which registered skill commands appear for each typed prefix.

### Expected merge conflict zones

- LOW: `slash-command-autocomplete.ts` skill filtering and its focused autocomplete regression test.

## 2026-07-29: Native Unicode LaTeX in Markdown conversations

### What changed

- `components/markdown.ts` registers bounded Marked block and inline tokenizers for `$...$`, `$$...$$`, `\(...\)`,
  and `\[...\]` math. Dollar delimiters require non-word outer boundaries, and bracket/parenthesis candidates stop at
  inline-code or competing opener boundaries. Currency, shell variables, code spans, and malformed delimiters remain
  literal, including partial streamed currency/shell pairs and math-like text after an unclosed inline-code opener.
- The dependency-free `components/latex.ts` converter uses a balanced parser for nested fractions, roots, text
  wrappers, symbols, and Unicode sub/superscripts. Formula length and nesting budgets fall back to the original text
  instead of partially converting or repeatedly rescanning untrusted input. A leading combining mark receives a
  dotted-circle anchor so terminal cell width agrees with the differential renderer.
- TeX epsilon/phi variants and escaped script markers stay distinct, complete command names prevent prefix
  corruption, and unknown commands remain readable. Display formulas inherit their surrounding style context.
- Coverage: `test/markdown.test.ts` proves ordinary-text boundaries, nested/budgeted conversion, streamed partial
  currency/shell and inline-code frames, CJK wide cells, inherited styles, malformed preservation, and focused
  `VirtualTerminal` cell widths including a column-zero combining mark.

### Why this cannot be expressed externally

The `Markdown` component owns tokenization before extension-facing coding-agent UI hooks run. Rendering formulas
consistently in assistant messages, nested Markdown structures, and every direct TUI consumer requires the parser seam.

### Expected merge conflict zones

- MEDIUM: `components/markdown.ts` parser construction and custom token branches.
- LOW: `components/latex.ts` symbol/script conversion tables and `test/markdown.test.ts` LaTeX cases.

## 2026-07-28: over-wide diagnostics stop rescanning settled large histories

### What changed

- `tui.ts` now formats the full over-wide render diagnostic only when strict mode needs it or before the first
  release-mode crash dump. Later over-wide release frames still truncate safely, but no longer map every rendered
  line through `visibleWidth()` after the one-shot dump has already been written.
- `__renderDiagnosticStats()` exposes diagnostic line-scan counts only under `PI_TUI_TEST_SEAMS=1`.
- `test/render-contract.test.ts` proves the first over-wide release frame scans diagnostic input and a second frame
  neither writes nor rescans the transcript.

### Why

The existing `overWideCrashDumpWritten` guard covered only the filesystem write. Building `crashData` happened before
that guard, so an animated row could rescan a large resumed transcript on every frame even though no second dump was
possible. Before the companion coding-agent throttle, a 34 MB session's 32 ms Working shimmer turned that
diagnostic work into a continuous CPU loop.

### Expected merge conflict zones

- LOW: `tui.ts` around release-mode over-wide truncation and crash diagnostics.
- LOW: `test/render-contract.test.ts` over-wide release behavior.

## 2026-07-28: setText prunes instead of clearing the paste registry; paste-state transfer API

### What changed

- `components/editor.ts` `setText()` no longer unconditionally clears the large-paste registry. It now prunes only entries whose markers do not appear in the new text (and resets numbering when the registry empties). Markers that survive a programmatic `getText()` → `setText()` round-trip stay live: they remain atomic segments and still expand to the full pasted body on submit and in `getExpandedText()`.
- Pruning matches the exact canonical marker string reconstructed from the stored body via the shared `formatPasteMarker()` helper (also used at insert time), so arbitrary new text that merely looks like a live marker (`[paste #1 +5 lines]` with a mismatched suffix) cannot accidentally revive a registry entry and expand to unrelated content.
- Provenance check: `setText()` retains an entry only if its canonical marker appears in BOTH the previous and the new text (a genuine carried-over round-trip). Stale registry entries — kill-line/word-delete remove marker text without touching the registry, intentionally, so yank can restore a killed marker — can no longer be revived by replacement text that coincidentally contains their exact marker. Explicit cross-instance transfers use `setPasteState()`, which skips the provenance check by design.
- New `getPasteState()` / `setPasteState()` on `Editor` plus optional `getPasteState?`/`setPasteState?` on the `EditorComponent` interface (exported `EditorPasteState`): snapshots the registry for transfer between editor instances. `setPasteState()` raises the paste counter above transferred ids (no collisions) and prunes entries whose markers are absent from the current text. The interface documents the paired contract: implement both together — callers treat an editor with `setPasteState` but no `getPasteState` as paste-unaware, because it could not re-export collapsed markers on a later hand-off.
- The submit/`getExpandedText()` expansion logic is extracted as the exported `expandPasteMarkers(text, state)` helper so consumers holding a paste snapshot (e.g. an editor hand-off where the source lacks `getExpandedText`) can expand markers without duplicating the marker grammar.
- Expansion and atomic segmentation are both canonical-exact and therefore consistent: only the exact marker string produced at paste time expands or merges into an atomic segment. Same-id text with a different suffix (e.g. a literal `[paste #1 +5 lines]` while entry #1 stores 12 lines) stays literal and is not treated atomically. Previously expansion was suffix-lenient and segmentation was id-based, so a coincidental same-id literal could be replaced by the stored body at submit.
- Previously any `setText` round-trip (dialog save/restore, queued-message restore, editor hand-off) orphaned live markers into dead literal text, so submitting sent the literal `[paste #1 +18 lines]` placeholder to the model instead of the pasted content.
- Tests: `test/editor.test.ts` "Paste marker atomic behavior" — round-trip preservation, queued-restore combination, selective/exact pruning, coincidental-marker rejection, cross-instance transfer, counter collision safety, and numbering reset.

### Why this cannot be expressed externally

The paste registry and marker segmentation are `Editor`-private state; consumers only see `getText()`/`setText()`/`getExpandedText()` and cannot preserve the registry across a round-trip themselves. Cross-instance transfer needs a first-class snapshot API for the same reason.

### Expected merge conflict zones

- LOW: `components/editor.ts` `setText()`, `prunePastes()`, `formatPasteMarker()`, `getPasteState()`/`setPasteState()`, and the handlePaste marker-insertion line.
- LOW: `editor-component.ts` optional paste-state methods; `index.ts` `EditorPasteState` export.
- LOW: `test/editor.test.ts` paste marker suite.

## 2026-07-17: Kitty graphics through tmux passthrough

### What changed

- `terminal-image.ts`: `detectCapabilities` no longer hard-disables images under tmux. It probes the
  effective `#{allow-passthrough}` value for the current pane (plus `#{client_termname}`) via
  `tmux display-message -p`; when passthrough is `on`/`all` and the outer terminal implements the Kitty
  graphics protocol (kitty/Ghostty/WezTerm via `client_termname` or leaked env hints), capabilities become
  `images: "kitty", tmuxPassthrough: true`. Both probes are dependency-injectable for tests.
- `terminal-image.ts`: new exported `wrapTmuxPassthrough(sequence)` wraps a sequence in a tmux DCS envelope
  (`ESC Ptmux; … ESC \` with every payload ESC doubled). `encodeKitty` wraps each APC chunk individually and
  `deleteKittyImage`/`deleteAllKittyImages` wrap their delete commands when `tmuxPassthrough` is active.
- `terminal-image.ts`: Kitty Unicode placeholder placement for split-safe tmux rendering. Direct passthrough
  placement draws at the outer terminal's cursor and breaks in split panes, so placeholder-capable outer
  terminals (kitty, Ghostty) get `kittyUnicodePlaceholders: true`: `encodeKitty` gains a `virtual` option
  (`U=1` virtual placement), `buildKittyPlaceholderRow` emits U+10EEEE cells with row/column (and id
  high-byte) diacritics plus the image id in the 24-bit foreground color, and `renderImage` returns per-row
  `lines` (first line carries the wrapped transmission). Placeholder cells are plain 1-column text, so tmux
  clips/scrolls/moves them with the pane. WezTerm (no placeholder support) stays on direct placement;
  `PI_TUI_TMUX_KITTY_PLACEMENT=placeholder|direct` overrides the heuristic. The `Image` component uses
  `result.lines` when present instead of one sequence line plus empty padding rows.
- `terminal-image.ts`: the tmux probe also reports `client_cell_width`/`client_cell_height`; when tmux images
  are enabled the detected cell size is adopted via `setCellDimensions` because tmux never answers the
  `CSI 16 t` cell-size query (verified against tmux 3.6), keeping image aspect ratios correct.
- `terminal-image.ts`/`index.ts`: `outerKittyGraphicsMode(clientTermname)` is exported so the coding-agent
  startup guidance can decide whether recommending `allow-passthrough` is useful for the attached terminal.
- `utils.ts`: `extractAnsiCode` learned DCS sequences (`ESC P … ST`), skipping doubled-ESC pairs so the
  escaped inner ST does not terminate the envelope early. Wrapped image lines therefore keep
  `visibleWidth === 0` and stay compatible with the TUI's Kitty image-line bookkeeping (id/row extraction in
  `tui.ts` uses `indexOf("\x1b_G")`, which still matches inside the doubled-ESC payload).

### Why this cannot be expressed externally

Image capability detection and Kitty sequence emission are `terminal-image.ts` internals consumed by the
`Image` component and the `TUI` renderer's image deletion/diff paths; extensions cannot re-wrap sequences the
renderer emits.

### Expected merge conflict zones

- MEDIUM: `terminal-image.ts` tmux branch of `detectCapabilities`, `encodeKitty` chunk assembly, and
  `renderImage` kitty branches.
- LOW: `utils.ts` `extractAnsiCode` escape-sequence branches; `components/image.ts` kitty line assembly.
- LOW: `index.ts` terminal-image export list; `test/terminal-image.test.ts` tmux capability tests.

## 2026-07-26: composable leading skill autocomplete

### What changed

- `autocomplete.ts` reopens slash suggestions for a `/skill:` token after a completed, known leading skill command and offers only skill commands there. Completion inserts the selected second skill command with its leading slash and trailing space.
- Other slash commands remain leading-only, and skill suggestions do not appear after prose or an unknown leading skill. This keeps the autocomplete contract aligned with the executable leading-run parser in coding-agent.

### Why this cannot be expressed externally

The shared autocomplete provider owns the suggestion and insertion decisions that editor consumers use before the coding-agent session receives a prompt.

### Expected merge conflict zones

- LOW: `autocomplete.ts` slash-command suggestion and completion branches. This fork-local diff is deliberately minimal because the file is shared with upstream pi.

## 2026-07-19: configurable render fps cap and shared segmenter exports

### What changed

- `packages/tui/src/tui.ts`: the static 16ms render throttle (`MIN_RENDER_INTERVAL_MS`) is now an instance field
  `#minRenderIntervalMs` (default 16ms — behavior unchanged for existing callers) plus `setMaxRenderFps(fps)`:
  fps is clamped to 30-120 and stored as `Math.floor(1000 / fps)` (120fps ⇒ 8ms interval).
- `packages/tui/src/index.ts`: exports `getGraphemeSegmenter` and `getWordSegmenter` from `utils.ts` so consumers
  (smooth-streaming reveal in coding-agent) share the single `Intl.Segmenter` instances.
- Tests: `packages/tui/test/render-fps-cap.test.ts` (mocked-timer throttle-delay assertions) and
  `packages/tui/test/segmenter-exports.test.ts` (root re-export identity).

### Why this cannot be expressed externally

The render throttle is `TUI`-private scheduler state; extensions and components can request renders but cannot
safely replace the minimum frame interval. The segmenters already existed as module singletons in `utils.ts` — only
the package-root export surface was missing.

### Expected merge conflict zones

- LOW: `packages/tui/src/tui.ts` around the scheduler field declarations and `scheduleRender()`.
- LOW: `packages/tui/src/index.ts` around the `utils.ts` re-export list.

## 2026-07-04: terminal ownership and restart hardening

### What changed

- `packages/tui/src/terminal.ts` (+ `index.ts` export): `ProcessTerminal` accepts `onExternalStdoutWrite`. While
  started, `process.stdout.write` is patched so writes not issued by the terminal itself are forwarded to the handler
  instead of reaching the screen; the terminal's own output goes through the captured raw writer. External writes
  previously interleaved with frames, scrolled the viewport, and permanently desynchronized differential rendering.
  Passthrough restores on `stop()`, and a throwing handler falls back to raw stdout so output is never lost.
- `packages/tui/src/terminal.ts`: `setTitle` strips C0/C1 control characters before emitting OSC 0 — an embedded
  BEL/ESC in session, tool, or extension titles terminated the sequence early and dumped the remainder as raw output.
- `packages/tui/src/tui.ts`: `renderRequested` and `inputRenderPending` are reset in both `stop()` and `start()`.
  A render requested within the pending window (nextTick or the 16ms throttle) or while stopped left
  `renderRequested` set, so every plain `requestRender()` after restart silently no-oped until a keypress.

### Why this cannot be expressed externally

- stdout ownership, OSC emission, and render-scheduling flags are `ProcessTerminal`/`TUI` internals; components and
  extensions cannot patch process streams or reset private scheduler state safely.

### Expected merge conflict zones

- MEDIUM: `packages/tui/src/terminal.ts` around `start()`/`stop()` stream handling and `setTitle`.
- LOW: `packages/tui/src/tui.ts` `stop()`/`start()` scheduling-state resets.
- LOW: `packages/tui/test/external-stdout-guard.test.ts`, `packages/tui/test/terminal.test.ts`.

## 2026-07-03: TUI rendering excellence gates

### What changed

- `packages/tui/src/tui.ts`: added multiplexer-aware full-render policy, bounded mux viewport repaint, opt-in
  viewport-bounded normalize/diff, scroll-then-diff for bounded concurrent mutations, cursor visibility write
  coalescing, SGR reset-after-clear coverage, and release-mode render-failure containment.
- `packages/tui/src/utils.ts`: replaced the width cache with a two-generation cache and added the measured
  SGR coalescing utility/report path; runtime SGR coalescing remains unwired because the measured byte reduction
  was below the adoption gate.

### Why this cannot be expressed externally

These behaviors depend on `TUI`'s private render state: previous and raw line snapshots, viewport offsets,
terminal dimensions, cursor bookkeeping, synchronized output framing, mux detection, image-row handling, and
row-clear invariants. Components and extensions can reduce churn or request renders, but they cannot safely
replace the renderer's terminal-byte decisions or update its internal cursor/viewport state.

### Expected merge conflict zones

- HIGH: `packages/tui/src/tui.ts` around `doRender()`, `fullRender()`, `renderViewportInsertScroll()`,
  `renderScrollbackReplay()`, `positionHardwareCursor()`, and render-error diagnostic handling.
- MEDIUM: `packages/tui/src/utils.ts` around width caching, terminal-output normalization, and ANSI parsing helpers.
- LOW: `packages/tui/test/tui-render.test.ts` flicker-budget and scrollback assertions when upstream changes
  renderer byte expectations.

## 2026-07-02: autowrap disabled during frame writes (ghost-line fix)

### What changed

- In `packages/tui/src/tui.ts`, every frame write is bracketed by `TUI.FRAME_BEGIN` (`DECSET 2026` + `DECRST 7`) and `TUI.FRAME_END` (`DECSET 7` + `DECRST 2026`) instead of bare synchronized-output markers.
- New regression: `packages/tui/test/regression-wrap-desync-ghost-line.test.ts`.

### Why

- Differential rendering tracks the cursor with relative moves only. When the terminal draws a row wider than `visibleWidth()` measured (East-Asian-ambiguous glyphs, emoji newer than the terminal's Unicode tables, decomposed Hangul jamo), the row physically wraps, the cursor drifts one row down, and every later single-row diff (e.g. the loader seconds tick) paints one row too low — leaving a stale, partially overwritten ghost line such as `Working (0s • esc to interrupt)` above the fresh one. With autowrap off during the frame, over-wide rows clip at the last column and the drift cannot happen. Autowrap is restored at frame end so the shell never observes the disabled state, even after a crash between frames.

### Expected upstream conflict zone

- MEDIUM: every `let buffer = "\x1b[?2026h"` / `buffer += "\x1b[?2026l"` site in `TUI.doRender()`, `fullRender()`, `renderViewportInsertScroll()`, and `renderScrollbackReplay()` — upstream edits to those literals will conflict with the `FRAME_BEGIN`/`FRAME_END` constants.

## 2026-05-20: Loader message animation is part of the shipped normal TUI

### What changed

- `packages/tui/src/components/loader.ts` supports `messageFormatter` with an independent message animation interval.
- Senpi's normal TUI depends on this for `Working (Xs • esc to interrupt)` shimmer; a loader that only animates the
  indicator frame is not compatible with the forked CLI.

### Why this cannot be expressed externally

The loader is instantiated by `InteractiveMode` during streaming. Extensions can replace the indicator options, but a
globally installed CLI must ship a TUI runtime whose `Loader` honors `messageFormatter`.

### Expected upstream conflict zone

- HIGH: `packages/tui/src/components/loader.ts` around `LoaderIndicatorOptions`, `setIndicator()`,
  `restartAnimation()`, and `updateDisplay()`.
- HIGH: package/release wiring that decides whether `@code-yeongyu/senpi` bundles this forked TUI runtime or installs
  upstream npm `@earendil-works/pi-tui`.

## 2026-05-18: flicker-free scrollback replay for offscreen expansion

### What changed

- In `packages/tui/src/tui.ts` `TUI.doRender()`, structural changes that begin above the previous viewport now replay the latest canonical transcript from the top of the visible viewport when the visible rows would otherwise be unchanged.
- In `packages/tui/test/tui-render.test.ts`, the Ctrl+O regression now checks the latest xterm scrollback suffix for multiple offscreen expanded blocks, not only the visible tail viewport.

### Why

- Terminal scrollback rows above the visible viewport cannot be rewritten in place. The earlier fork-only differential remap updated `previousLines` without writing a new canonical transcript, so older collapsed tool/read blocks stayed visually collapsed while the bottom block appeared updated. A full screen clear fixed the stale scrollback but reintroduced visible flicker, so the replay now avoids both `ESC[2J` and `ESC[3J` and validates the newest canonical suffix instead of trying to delete historical rows.

### Expected merge conflict zones

- HIGH: `TUI.doRender()` around the `firstChanged < prevViewportTop` branch, because this preserves the fork's no-viewport-clear behavior while adding a scrollback-only replay path.
- LOW: `packages/tui/test/tui-render.test.ts` under `TUI viewport remap for above-viewport growth`.

## 2026-05-15: in-place repaint for above-viewport collapse

### What changed

- In `packages/tui/src/tui.ts` `TUI.doRender()`, content shrinkage that starts above the current viewport now remaps the viewport to the new bottom and uses the existing in-place viewport repaint path instead of forcing `fullRender(true)`.
- In `packages/tui/test/tui-render.test.ts`, regressions now cover a direct above-viewport collapse and repeated Ctrl+O-equivalent expand/collapse toggles.

### Why

- Ctrl+O toggles every expandable chat item. When expanded tool output collapses above the visible rows, the old shrink branch cleared the screen and scrollback (`ESC[2J`/`ESC[3J]`), which produced a visible TUI flash even when the final visible tail rows were unchanged.

### Expected merge conflict zones

- MEDIUM: `TUI.doRender()` around the `firstChanged < prevViewportTop` remap branch, because this fork already carries upstream-divergent differential repaint logic there.
- LOW: `packages/tui/test/tui-render.test.ts` under `TUI viewport remap for above-viewport growth`.

## 2026-05-11: insert-scroll fast path for expanded streaming output

### What changed

- In `packages/tui/src/tui.ts` `TUI.doRender()`, streaming inserts that move the viewport down while leaving a stable bottom suffix now use a scroll-region update for the changed viewport prefix, then paint only the newly inserted rows.
- The fast path skips image rows and overlays, preserving the existing safer repaint paths for cases where terminal-owned image placement or overlay composition makes scroll-region edits risky.
- In `packages/tui/test/tui-render.test.ts`, an expanded-output regression now asserts repeated appends avoid viewport/scrollback clears, keep DECSET 2026 balanced, preserve the final viewport, and avoid repainting stable tail rows every tick.

### Why this cannot be expressed externally

The decision depends on internal renderer state: previous and next viewport slices, line-count delta, stable suffix detection, image-line detection, hardware cursor bookkeeping, and synchronized terminal writes. Components and extensions can reduce churn, but cannot safely emit scroll-region edits or update `TUI`'s private viewport/cursor state.

### Expected upstream conflict zone

- `packages/tui/src/tui.ts` near the viewport remap and differential render branches in `doRender()`.
- `packages/tui/test/tui-render.test.ts` in `TUI viewport remap for above-viewport growth`.

## 2026-05-10: viewport remap repaint fix for Ctrl-O expansion

### What changed

- In `packages/tui/src/tui.ts` `TUI.doRender()`, above-viewport growth that remaps `viewportTop` now repaints only the visible viewport rows in place under synchronized output instead of falling back to a post-init full replay path.
- The repaint path deletes only kitty images in the previously visible viewport slice before rewriting rows, preserving image cleanup without clearing scrollback.
- In `packages/tui/test/tui-render.test.ts`, the above-viewport expansion regression now also asserts no raw `\x1b[2J`/`\x1b[3J` appears and verifies visible expanded rows are repainted while DECSET 2026 remains balanced.

### Why this cannot be expressed externally

The decision point depends on internal renderer bookkeeping (`prevViewportTop`, `viewportTop`, `hardwareCursorRow`, kitty image ID tracking, and synchronized write boundaries). Extensions/components can trigger renders but cannot replace this internal fallback behavior or safely rewrite only viewport rows at this stage.

### Expected upstream conflict zone

- `packages/tui/src/tui.ts` around the `firstChanged < prevViewportTop` branch inside `doRender()` (viewport remap handling and fallback path).
- `packages/tui/test/tui-render.test.ts` in `TUI viewport remap for above-viewport growth` assertions.

## What changed

- Tighten `TUI.doRender()` fallback paths so streaming updates can stay on the differential renderer instead of clearing the full screen when unchanged visible viewport rows are stable.
- Keep synchronized output (`DECSET 2026`) balanced around every differential write path.
- Add flicker-budget regression tests for synthetic streaming workloads in `packages/tui/test/tui-render.test.ts`.

## Why this cannot be expressed externally

The fallback decisions live inside `TUI.doRender()` and depend on private renderer state: `previousLines`, viewport offsets, terminal dimensions, cursor row tracking, and the line-diff window. Extension hooks and components can request renders, but they cannot override the internal decision to call `fullRender(true)` or wrap terminal writes with synchronized output.

Component-level caching is added in coding-agent components because high-frequency assistant/tool updates rebuild render trees during streaming. External extensions can register alternate renderers, but they cannot memoize the built-in assistant and tool execution components without replacing core interactive-mode rendering.

## Expected upstream conflict zones

- `packages/tui/src/tui.ts`: `TUI.doRender()` fallback branches around width/height changes, `clearOnShrink`, deleted-line handling, viewport-shift handling, and synchronized output writes.
- `packages/tui/src/tui.ts`: `fullRender` paths and `fullRedrawCount` accounting.
- `packages/coding-agent/src/modes/interactive/components/assistant-message.ts`: assistant streaming render cache.
- `packages/coding-agent/src/modes/interactive/components/tool-execution.ts`: tool execution streaming render cache.
- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: streaming render request audit comments near `message_update` and `tool_execution_update`.

## Test surface added

- `flicker budget under streaming` in `packages/tui/test/tui-render.test.ts` verifies:
  - full clear sequence count stays at the initial render only,
  - ANSI escape bytes remain below the content-byte budget,
  - every `DECSET 2026` begin has a matching end,
  - no `fullRender(true)` equivalent clear occurs after the init phase.

## Atomic image markers for clipboard-pasted images (2026-08-18)

### What changed

- `packages/tui/src/image-markers.ts` (new): `ImageMarkerRegistry` tracks the ids of atomic `[Image #N]` markers living in editor text, storing ids only and never image bytes. It guarantees the visible numbers stay a contiguous `1..k` sequence (via `canonicalize()`), exposes `authorizedMarkers()` for markers occurring exactly once (the only ones safe to treat as atomic), and supports single-occurrence removal plus `EditorImageState` snapshots for transfer between editor instances.
- `packages/tui/src/paste-markers.ts`: marker segmentation generalized so paste markers and image markers share the same atomic-segment machinery instead of the paste path owning a private tokenizer.
- `packages/tui/src/components/editor.ts`: image markers are treated as atomic editor segments. `insertImageMarker()` inserts the next `[Image #N]` marker at the cursor and returns its id, backspace/delete removes a marker whole, `getImageMarkerState()`/`setImageMarkerState()` export and install registry snapshots, and `onImageMarkersChanged` reports the ids in text reading order whenever markers are added, removed, pruned, or renumbered.
- `packages/tui/src/editor-component.ts`: the `EditorComponent` interface gains the optional image-marker API (`insertImageMarker`, `getImageMarkerState`, `setImageMarkerState`, `onImageMarkersChanged`) with paired-contract docs: an editor exposing insertion without the change callback is treated as image-unaware and receives the plain text path instead.
- `packages/tui/src/index.ts`: exports the image-marker surface (`ImageMarkerRegistry`, `EditorImageState`, `ImageMarkerCanonicalization`, `ImageMarkerRemoval`, `IMAGE_MARKER_REGEX`, `IMAGE_MARKER_SINGLE`, `formatImageMarker`, `isImageMarker`, `imageMarkerId`).

### Why

- Pasting a clipboard image used to insert the raw temp file path into the composer, leaking local filesystem paths into prompts and transcripts. Atomic markers let the editor display `[Image #1]` while the payload lives outside the text, and contiguous renumbering keeps the Nth marker mapped to the Nth submitted image.

### Why an extension could not handle it

- Cursor discipline, segment atomics, and the editor's text model are TUI internals; an extension can compose components but cannot make backspace delete a marker whole or keep registry ids synchronized with visible numbers across editor instances.

### Expected merge conflict zones

- MEDIUM: `packages/tui/src/components/editor.ts` (segment handling around cursor movement and deletion) and `packages/tui/src/paste-markers.ts` (the generalized segmentation shared with paste markers).
- LOW: `packages/tui/src/image-markers.ts` (new fork-owned file, no upstream counterpart), `packages/tui/src/editor-component.ts` (additive optional interface members), and the `packages/tui/src/index.ts` export lists.

## 2026-09-03 - Port upstream #8028 bounded main-screen rendering

### What changed

- `packages/tui/src/tui.ts`: main-screen render writes are emitted in bounded 1 MiB chunks, including full redraws and differential updates, so large image-heavy frames cannot exceed V8 string limits while preserving the fork's synchronized frames and viewport renderer.

### Why

- Upstream #8028 prevents V8 string-length crashes when a main-screen render contains very large terminal-image payloads. The fork renderer lives in `TuiBase`, so the bounded write behavior is ported there rather than replacing the fork's thin `TuiMainScreen` subclass.

### Why this lives in the fork

- `TuiBase` owns the fork's main-screen differential renderer, insert-scroll path, scrollback handling, and lifecycle state; no extension boundary can safely split its terminal frame writes.

### Expected merge conflict zones

- `packages/tui/src/tui.ts` around full-render and differential-render terminal writes; `packages/tui/src/tui-main-screen.ts` remains a thin state-capture subclass.

## 2026-09-12 - Upstream sync (upstream/main@71dca871) integration repairs

### What changed

- `packages/tui/src/components/box.ts`: fork `Container` disposal semantics (`dispose()` idempotent via a `disposed` flag, `clear()` disposing children, `detachAll()` detaching without disposing for reuse) alongside upstream's mouse layout cache and child hit-testing.
- `packages/tui/src/components/editor.ts`: fork atomic paste and image markers (`MarkerKind`, marker-aware segmentation, `removePasteMarker`/`removeImageMarker` with renumbering), undo snapshots carrying attachment payloads, `normalizeWarpWslShiftEnterInput` seam and the `@`/`#`/`$` autocomplete triggers, on top of upstream's mouse selection.
- `packages/tui/src/components/select-list.ts`: fork `SelectListRowParts`/`renderRow` row composer and ranking beside upstream's `mousePressedIndex`/`handleMouse`/`getVisibleRange`.
- `packages/tui/src/index.ts`: fork exports (fullscreen transcript search, atomic image markers, `expandPasteMarkers`, `ProcessTerminalOptions`, `calculateImageRows`, `sanitizeTerminalLabel`/`shortenImagePath`) with upstream's `MouseRegion`/native clipboard exports.
- `packages/tui/src/terminal.ts`: fork dead-terminal detection (`EIO`/`EPIPE`/`ENOTCONN` codes, Bun errno fallbacks), shared stdin error dispatcher, keyboard-enhancement state, Warp/WSL shift+enter normalization, `ProcessTerminalOptions.onExternalStdoutWrite`, multiplexer detection; upstream's `getNativePlatformHelper()` VT-input path was adopted.
- `packages/tui/src/tui-alt-screen.ts`: the fork keeps the `deleteAltScreenKittyImages` teardown name (three call sites) around upstream's mouse/scrollbar/search additions.
- `packages/tui/src/utils.ts`: fork two-generation width cache, `coalesceAdjacentSgr`, DCS/tmux passthrough escaping and grapheme/word helpers, plus upstream's `getActiveBackgroundAnsi`.

### Why

- The fork renderer's paste/image provenance, disposal contract, terminal fault tolerance and width caching are product invariants pinned by fork tests; upstream's mouse, scrollbar and native-platform work was layered onto them.

### Why an extension could not handle it

- These are the TUI library primitives every component and the coding agent build on.

### Expected merge conflict zones

- HIGH: `packages/tui/src/components/editor.ts` marker handling and input dispatch; `packages/tui/src/terminal.ts` `ProcessTerminal` start/stop.
- MEDIUM: `packages/tui/src/index.ts` export list; `packages/tui/src/utils.ts` width cache and ANSI helpers; `select-list.ts` render path.
- LOW: `box.ts` lifecycle methods; `tui-alt-screen.ts` teardown call sites.

## 2026-09-28 - The skill: namespace row drills down instead of submitting (senpi#2249)

### What changed

- `packages/tui/src/slash-command-autocomplete.ts`: `isSlashNamespaceItem(value)` names the namespace rule (a slash item whose value ends in `:`, today only `skill:`).
- `packages/tui/src/autocomplete.ts`: `CombinedAutocompleteProvider.applyCompletion` completes a namespace item as `/skill:` with no trailing space, so the namespace's own list can follow; every other command keeps `/name `.
- `packages/tui/src/components/editor.ts`: Enter and Tab on a namespace row apply that completion and re-request suggestions instead of submitting; public `openAutocomplete()` requests suggestions at the cursor.
- `packages/tui/src/editor-component.ts`: optional `openAutocomplete?()` on `EditorComponent`.

### Why

- The `skill:` row is an autocomplete-only drill-down with no command behind it. Enter submitted `/skill: ` to the model, and the trailing space kept the skill list from opening even on Tab.

### Why an extension could not handle it

- Picker confirm handling and completion text live in the editor and the combined provider; an extension cannot intercept the editor's Enter before it submits.

### Expected merge conflict zones

- MEDIUM: the autocomplete `tui.select.confirm` and `tui.input.tab` branches in `packages/tui/src/components/editor.ts`; the slash-command branch of `CombinedAutocompleteProvider.applyCompletion` in `packages/tui/src/autocomplete.ts`.
- LOW: the added optional member in `packages/tui/src/editor-component.ts`.

## 2026-10-02 - Adopted upstream TUI fixes (upstream v1.0.0 sync)

### What changed

- `packages/tui/src/autocomplete.ts`
- `packages/tui/src/components/box.ts`
- `packages/tui/src/components/markdown.ts`
- `packages/tui/src/components/text.ts`
- `packages/tui/src/index.ts`
- `packages/tui/src/tui-alt-screen.ts`
- `packages/tui/src/utils.ts`

The upstream fixes are kept: no color bleed at slice boundaries, less memory per rendered message, one copy of each rendered line, and slash-command completion after leading whitespace (D-13). The fork's regular default stays.

### Why

Up streaming rendering bugs the fork has the same code for; the alternate-screen default is the only upstream change not taken (D-5).

### Why an extension could not handle it

Rendering internals below any extension hook.

### Expected merge conflict zones

Upstream TUI fixes in these files at the next sync.

## 2026-10-12 - Editor keyword-run highlight hook (senpi#3160)

### What changed

- `packages/tui/src/components/editor.ts`
- `packages/tui/src/components/editor-line-render.ts`
- `packages/tui/src/index.ts`

`EditorTheme` gains an optional `keywordHighlight` (`find` over the whole text joined with `\n`, `style` per character with its run offset and length). `Editor.render` caches runs per text and splits them per logical line and wrap chunk; `renderEditorLine` cuts segments at run edges, drops runs that overlap a mention, and styles the cursor grapheme in reverse video as before. `EditorKeywordHighlight` is exported from the barrel.

### Why

OmO's desktop composer paints reserved prompt keywords (`ulw`, `mass ulw`, `ulw research`, ...) with a rainbow; the TUI editor had no per-character decoration seam, so the same cue was missing in the terminal.

### Why an extension could not handle it

Row composition, wrapping and the cursor grapheme live inside `Editor.render`; an extension can only replace the whole editor, not decorate characters inside its rows.

### Expected merge conflict zones

- MEDIUM: `Editor.render` around the `renderEditorLine` call and `EditorTheme` in `packages/tui/src/components/editor.ts`.
- LOW: the `Editor` export block in `packages/tui/src/index.ts`.
