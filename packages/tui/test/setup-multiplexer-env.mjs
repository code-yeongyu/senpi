import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { scrubTerminalEnv } from "../../../scripts/test-terminal-env.mjs";

// Test bootstrap: neutralize the developer's terminal-multiplexer environment
// before any TUI test runs.
//
// TUI multiplexer detection (`isMultiplexerSession` in `src/mux.ts`) reads
// TMUX/TMUX_PANE/STY/ZELLIJ from `process.env` to decide whether to preserve
// pane scrollback, which suppresses the `ESC[3J` scrollback reset on the
// default render path. Tests that assert that default, non-multiplexer path
// would otherwise fail when the suite is run inside tmux/screen/zellij — even
// though CI (which has no multiplexer) passes — because they inherit the
// ambient markers.
//
// herdr panes are scrubbed for the same reason: their environment markers
// (`TERM_PROGRAM=herdr`, `HERDR_ENV`, `HERDR_PANE_ID`) arm the Kitty graphics
// probe in every TUI-booting test (extra terminal writes, a pending 500ms
// timer, and a resolution repaint), which deterministic render-timing tests
// cannot tolerate and CI never sees. Probe behavior is covered explicitly by
// `test/kitty-graphics-probe.test.ts` via `withEnv`.
//
// Clearing the markers here makes the test baseline deterministic and identical
// to CI regardless of the developer's terminal. Tests that exercise the
// multiplexer render path opt in explicitly via `withEnv({ TMUX: ... })` or an
// injected `muxDetector`, so this scrub never hides multiplexer behavior.
//
// Wired in via `--import ./test/setup-multiplexer-env.mjs` in the package
// `test` script. Node's test runner propagates `--import` to the per-file
// worker processes, so every test file starts from the same non-multiplexer
// baseline. Kept as plain `.mjs` so it loads without the tsx transform and is
// not subject to the src-only build type-check.

// The terminal the suite is started from is scrubbed too: Ghostty, Kitty, WezTerm and Warp support images, so the TUI
// asks them for the cell size right after its first frame, one more write than CI sees.
scrubTerminalEnv(process.env);

// Fullscreen paints at the refresh rate of the real display, and a wait for a frame that suits 60Hz is too short at
// 30Hz. Every test therefore sees a 60Hz display; test/render-fps-cap.test.ts installs a helper of its own.
if (process.platform === "darwin") {
	const helper = createRequire(import.meta.url)(
		fileURLToPath(
			new URL(`../native/darwin/prebuilds/darwin-${process.arch}/darwin-platform.node`, import.meta.url),
		),
	);
	helper.getDisplayRefreshRate = async () => 60;
}
