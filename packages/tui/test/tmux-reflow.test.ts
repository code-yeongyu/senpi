import assert from "node:assert/strict";
import { it } from "node:test";
import type { TmuxReflow } from "../src/tmux-reflow.ts";
import { TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import {
	FRAME_BEGIN,
	LoggingVirtualTerminal,
	muxOptions,
	nonMuxOptions,
	StaticComponent,
} from "./mux-scrollback-harness.ts";

class ReflowTerminal extends LoggingVirtualTerminal {
	queries = 0;
	answer?: (reply: TmuxReflow | undefined) => void;
	queryTmuxReflow(): Promise<TmuxReflow | undefined> {
		this.queries++;
		return new Promise((resolve) => {
			this.answer = resolve;
		});
	}
}

function session(mode: "mux" | "plain" | "fullscreen" = "mux") {
	const terminal = new ReflowTerminal(15, 4);
	const ui =
		mode === "fullscreen"
			? new TuiAltScreen(terminal)
			: new TUI(terminal, mode === "mux" ? muxOptions() : nonMuxOptions());
	const content = new StaticComponent();
	content.lines = ["first", "second", "third", "fourth", "editor"];
	ui.addChild(content);
	ui.start();
	ui.renderNow();
	terminal.clearWrites();
	terminal.resize(60, 4);
	ui.renderNow();
	return { terminal, ui, content };
}

const snapshot = { width: 60, height: 4, cursorRow: 1, rows: ["fourth", "editor"] };

it("does not carry an old history boundary into a replacement document", async () => {
	const { terminal, ui, content } = session();
	try {
		terminal.answer?.(snapshot);
		assert.deepEqual(await terminal.flushAndGetViewport(), ["", "", "fourth", "editor"]);
		content.lines = ["new title", "new body", "new tail", "next", "prompt"];
		ui.renderNow();
		assert.deepEqual(await terminal.flushAndGetViewport(), content.lines.slice(-4));
	} finally {
		ui.stop();
	}
});

it("counts committed words across a new hard wrap, not the old row indices", async () => {
	const { terminal, ui, content } = session();
	try {
		content.lines = ["first second", "third", "fourth", "editor"];
		terminal.answer?.(snapshot);
		assert.deepEqual(await terminal.flushAndGetViewport(), ["", "", "fourth", "editor"]);
		assert.doesNotMatch(terminal.getWrites(), /first|second|third/);
	} finally {
		ui.stop();
	}
});

it("coalesces changes and samples the new geometry instead of painting a stale answer", async () => {
	const { terminal, ui, content } = session();
	try {
		terminal.resize(45, 4);
		ui.renderNow();
		assert.equal(terminal.queries, 1);
		terminal.answer?.(snapshot);
		await Promise.resolve();
		assert.equal(terminal.getWrites(), "");
		ui.renderNow();
		assert.equal(terminal.queries, 2);
		content.lines = [...content.lines, "append"];
		terminal.answer?.({ ...snapshot, width: 45 });
		assert.deepEqual(await terminal.flushAndGetViewport(), ["", "fourth", "editor", "append"]);
	} finally {
		ui.stop();
	}
});

for (const action of ["stop", "force"]) {
	it(`ignores a reply after ${action}`, async () => {
		const { terminal, ui } = session();
		assert.equal(terminal.queries, 1);
		if (action === "stop") ui.stop();
		else ui.renderNow(true);
		terminal.clearWrites();
		terminal.answer?.(snapshot);
		await terminal.flush();
		assert.equal(terminal.getWrites(), "");
		if (action !== "stop") ui.stop();
	});
}

for (const mode of ["plain", "fullscreen"] as const) {
	it(`keeps ${mode} resize synchronous without querying tmux`, () => {
		const { terminal, ui } = session(mode);
		try {
			assert.equal(terminal.queries, 0);
			assert.ok(terminal.getWrites().includes(FRAME_BEGIN));
		} finally {
			ui.stop();
		}
	});
}
