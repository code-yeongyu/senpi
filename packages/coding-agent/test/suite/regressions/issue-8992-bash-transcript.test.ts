import { TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../../src/core/tools/truncate.ts";
import { BashExecutionComponent, BashExecutionView } from "../../../src/modes/interactive/components/bash-execution.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

beforeAll(() => {
	initTheme(undefined, false);
});

function withCommand(check: (command: BashExecutionComponent) => void): void {
	const ui = new TUI(new VirtualTerminal(96, 28));
	const command = new BashExecutionComponent("make test", ui);
	try {
		check(command);
	} finally {
		command.dispose();
		ui.stop();
	}
}

function rows(command: BashExecutionComponent, width = 96): string[] {
	return command.render(width).map((line) => stripAnsi(line).trim());
}

// senpi#8992: both the initial block and a continuation exceeded the engine's argument limit.
for (const prefix of ["", "first part "]) {
	it("handles a million rows " + (prefix ? "after an open line" : "in the first chunk"), () => {
		withCommand((command) => {
			if (prefix) command.appendOutput(prefix);
			const block = "start\n" + "x\n".repeat(1_000_000) + "finished\n";
			command.appendOutput(block);
			command.setComplete(0, false, undefined, "full.log");
			expect(command.getOutput()).toBe(prefix + block);
			const preview = rows(command);
			expect(preview).toContain("finished");
			expect(preview.join("\n")).toContain(String(DEFAULT_MAX_LINES - 20) + " more lines");
			expect(preview.join("\n")).toContain("Output truncated. Full output: full.log");
			command.setExpanded(true);
			const expanded = rows(command);
			expect(expanded.filter((row) => row === "x")).toHaveLength(DEFAULT_MAX_LINES - 1);
			expect(expanded).not.toContain(prefix + "start");
			expect(expanded).toContain("finished");
		});
	});
}

it("keeps the oversized final line until it is followed by another line", () => {
	withCommand((command) => {
		const line = "z".repeat(DEFAULT_MAX_BYTES * 3);
		command.appendOutput(line + "\ud83d");
		command.appendOutput("\ude42\r\n");
		expect(rows(command).join("")).toContain("🙂");
		expect(command.getRenderRevision()).toBeUndefined();
		command.appendOutput("\u001b[32mnext\u001b[0m\rend");
		expect(command.getRenderRevision()).toBeUndefined();
		expect(rows(command, 48)).toContain("next");
		command.setComplete(7, false, undefined, "full.log");
		const settled = command.getRenderRevision();
		expect(settled).toBeTypeOf("number");
		command.setExpanded(true);
		const expanded = command.getRenderRevision();
		expect(expanded).not.toBe(settled);
		command.invalidate();
		expect(command.getRenderRevision()).not.toBe(expanded);
		const text = rows(command).join("\n");
		expect(text).not.toContain("zzzz");
		expect(text).toContain("next\nend");
		expect(text).toContain("(exit 7)");
		expect(command.getOutput()).toBe(line + "🙂\nnext\nend");
	});
});

it("counts the final newline against the byte limit and preserves an unterminated line across updates", () => {
	withCommand((command) => {
		const exact = "a".repeat(DEFAULT_MAX_BYTES - 6) + "\nfinal";
		command.appendOutput(exact.slice(0, -2));
		command.appendOutput("al");
		expect(command.getOutput()).toBe(exact);
		command.setComplete(0, false, undefined, "full.log");
		expect(rows(command).join("\n")).not.toContain("Output truncated");
		command.appendOutput("\n");
		command.setComplete(undefined, true, undefined, "full.log");
		const text = rows(command).join("\n");
		expect(text).toContain("final");
		expect(text).toContain("(cancelled)");
		expect(text).toContain("Output truncated. Full output: full.log");
		expect(command.getOutput()).toBe(exact + "\n");
	});
});

it("paints the built-in transcript on the next frame and keeps the spill link after resize", async () => {
	const terminal = new VirtualTerminal(96, 36);
	const ui = new TUI(terminal);
	const view = new BashExecutionView("make test", ui);
	ui.addChild(view);
	const paint = async () => {
		ui.renderNow();
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	try {
		ui.start();
		view.appendOutput("first line\n");
		expect(await paint()).toContain("first line");
		view.appendOutput("line\n".repeat(DEFAULT_MAX_LINES + 10));
		view.appendOutput("last ");
		view.appendOutput("line");
		const live = await paint();
		expect(live).toContain("last line");
		expect(live).not.toContain("first line");

		view.appendOutput(" of output\n");
		view.setComplete(0, false, undefined, "full.log");
		const finished = await paint();
		expect(finished).toContain("last line of output");
		expect(finished).toContain("Output truncated. Full output: full.log");
		terminal.resize(64, 36);
		const resized = await paint();
		expect(resized).toContain("last line of output");
		expect(resized).toContain("full.log");
	} finally {
		view.dispose();
		ui.stop();
	}
});
