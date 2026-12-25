/**
 * Redraws Extension
 *
 * Exposes /tui to show TUI redraw stats and /redraw to repaint the whole TUI.
 */

import { Text, type TUI } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "../types.ts";

/** The running TUI, borrowed through an empty custom component that closes at once. */
async function currentTui(ctx: ExtensionCommandContext): Promise<TUI | undefined> {
	let current: TUI | undefined;
	await ctx.ui.custom<void>((tui, _theme, _keybindings, done) => {
		current = tui;
		done(undefined);
		return new Text("", 0, 0);
	});
	return current;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("tui", {
		description: "Show TUI stats",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			const tui = await currentTui(ctx);
			ctx.ui.notify(`TUI full redraws: ${tui?.fullRedraws ?? 0}`, "info");
		},
	});

	pi.registerCommand("redraw", {
		description: "Redraw the whole screen, scrollback included",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") return;
			const tui = await currentTui(ctx);
			// Rebuild every component, then repaint from a cleared screen once the borrowed component is gone.
			tui?.invalidate();
			tui?.requestRender(true);
		},
	});
}
