/**
 * Removes from a test process what tells the TUI which terminal or multiplexer it runs in, so that a suite started from
 * any terminal sees what CI sees. Tests that need such a terminal set its variables themselves.
 */
export function scrubTerminalEnv(env) {
	for (const key of [
		"TMUX",
		"TMUX_PANE",
		"STY",
		"ZELLIJ",
		"HERDR_ENV",
		"HERDR_PANE_ID",
		"HC_TERMINAL_ID",
		"TERM_PROGRAM",
		"TERM_PROGRAM_VERSION",
		"KITTY_WINDOW_ID",
		"GHOSTTY_RESOURCES_DIR",
		"WEZTERM_PANE",
		"WARP_SESSION_ID",
		"WARP_TERMINAL_SESSION_UUID",
		"ITERM_SESSION_ID",
	])
		delete env[key];
	if (/ghostty|kitty|rex/i.test(env.TERM ?? "")) env.TERM = "xterm-256color";
}
