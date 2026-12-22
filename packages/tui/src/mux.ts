export function isMultiplexerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(
		env.TMUX ||
		env.TMUX_PANE ||
		env.STY ||
		env.ZELLIJ ||
		env.HERDR_PANE_ID ||
		env.HC_TERMINAL_ID ||
		env.HERDR_ENV === "1",
	);
}

export function useLegacyMuxRender(): boolean {
	return process.env.PI_TUI_LEGACY_MUX_RENDER === "1";
}

export function viewportRenderEnabled(): boolean {
	return process.env.PI_TUI_VIEWPORT_RENDER !== "0";
}
