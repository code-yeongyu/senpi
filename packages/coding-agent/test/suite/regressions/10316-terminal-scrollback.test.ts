import { afterEach, describe, expect, it } from "vitest";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import type { TerminalRuntimeSession } from "../../../src/core/extensions/builtin/terminal/runtime-session.ts";
import {
	resolveTerminalSettings,
	TERMINAL_SETTINGS_DEFAULTS,
} from "../../../src/core/extensions/builtin/terminal/settings.ts";
import { DEFAULT_SCROLLBACK } from "../../../src/core/extensions/builtin/terminal/shared.ts";
import { createBashOutputTool } from "../../../src/core/extensions/builtin/terminal/tools/bash-output.ts";
import { createBashResizeTool } from "../../../src/core/extensions/builtin/terminal/tools/bash-resize.ts";
import { contextFor, firstText } from "./10316-support.ts";

async function waitForOutput(runtime: TerminalRuntimeSession, marker: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const settle = (outcome: () => void) => {
			unsubscribeOutput();
			unsubscribeExit();
			outcome();
		};
		const unsubscribeOutput = runtime.onOutput((chunk) => {
			if (chunk.includes(marker)) settle(resolve);
		});
		const unsubscribeExit = runtime.session.onExit(() => {
			if (runtime.fullOutput().includes(marker)) settle(resolve);
			else settle(() => reject(new Error(`exited without ${marker}`)));
		});
		if (runtime.fullOutput().includes(marker)) settle(resolve);
	});
}

function linesScript(count: number, tail = "DONE"): string {
	return [
		`for (let i = 1; i <= ${count}; i++) process.stdout.write("row-" + i + "\\r\\n");`,
		`process.stdout.write(${JSON.stringify(`${tail}\r\n`)});`,
		"process.stdin.resume();",
	].join(" ");
}

const FULLSCREEN_SCRIPT = [
	"const w = (s) => process.stdout.write(s);",
	'for (let i = 1; i <= 400; i++) w("normal-" + i + "\\n");',
	'w("\\x1b[?1049h\\x1b[2J\\x1b[H");',
	'for (let r = 1; r <= 12; r++) w("\\x1b[" + r + ";1HROW " + r + " BASE");',
	'for (let i = 0; i < 2000; i++) { const r = 2 + (i % 10); w("\\x1b[" + r + ";1HROW " + r + " UP" + String(i).padStart(4, "0")); }',
	'w("\\x1b[12;1HSTATUS READY 2000");',
	"process.stdin.resume();",
].join(" ");

describe("terminal session scrollback", () => {
	const managers: TerminalManager[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.teardown();
	});

	it("keeps the 300-line default and gives it to a new session", async () => {
		expect(DEFAULT_SCROLLBACK).toBe(300);
		expect(TERMINAL_SETTINGS_DEFAULTS.scrollback).toBe(300);
		expect(resolveTerminalSettings(undefined).scrollback).toBe(300);

		const manager = new TerminalManager();
		managers.push(manager);
		const { id, runtime } = await manager.create("default-scrollback", {
			command: process.execPath,
			args: ["-e", linesScript(400)],
			cwd: process.cwd(),
			cols: 80,
			rows: 10,
		});
		await waitForOutput(runtime, "DONE");
		const screen = firstText(
			await createBashOutputTool(contextFor(manager, 80, 10)).execute("peek", { bash_id: id, view: "screen" }),
		);
		expect(screen).toContain("row-400");
		const snapshot = runtime.snapshot();
		expect(snapshot.scrollback).toHaveLength(300);
		expect(snapshot.scrollback.length).toBeLessThan(390);
	});

	it("keeps a person's scrollback setting, including 0", async () => {
		expect(resolveTerminalSettings({ scrollback: 0 }).scrollback).toBe(0);
		expect(resolveTerminalSettings({ scrollback: 120 }).scrollback).toBe(120);

		const manager = new TerminalManager({ scrollback: 0 });
		managers.push(manager);
		const { id, runtime } = await manager.create("zero-scrollback", {
			command: process.execPath,
			args: ["-e", linesScript(120)],
			cwd: process.cwd(),
			cols: 80,
			rows: 10,
		});
		await waitForOutput(runtime, "DONE");
		const screen = firstText(
			await createBashOutputTool(contextFor(manager, 80, 10)).execute("peek", { bash_id: id, view: "screen" }),
		);
		expect(screen).toContain("row-120");
		expect(runtime.snapshot().scrollback).toEqual([]);
	});

	it("shows the recent screen after a resize makes it taller", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const { id, runtime } = await manager.create("tall-again", {
			command: process.execPath,
			args: ["-e", linesScript(400)],
			cwd: process.cwd(),
			cols: 80,
			rows: 10,
		});
		await waitForOutput(runtime, "DONE");
		const context = contextFor(manager, 80, 10);
		const resized = await createBashResizeTool(context).execute("tall", { bash_id: id, cols: 80, rows: 30 });
		expect(resized.isError).toBeFalsy();
		const screen = firstText(await createBashOutputTool(context).execute("peek", { bash_id: id, view: "screen" }));
		const rows = screen.split("\n").slice(1);
		expect(rows).toHaveLength(29);
		expect(rows[0]).toBe("row-373");
		expect(rows.at(-2)).toBe("row-400");
		expect(rows.at(-1)).toBe("DONE");
	});

	it("shows a full-screen program's screen at the first view:screen request after it ran a while", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const { id, runtime } = await manager.create("fullscreen", {
			command: process.execPath,
			args: ["-e", FULLSCREEN_SCRIPT],
			cwd: process.cwd(),
			cols: 80,
			rows: 12,
		});
		await waitForOutput(runtime, "STATUS READY 2000");
		const screen = firstText(
			await createBashOutputTool(contextFor(manager, 80, 12)).execute("first-screen", {
				bash_id: id,
				view: "screen",
			}),
		);
		expect(screen).toContain("ROW 1 BASE");
		expect(screen).toContain("ROW 11 UP1999");
		expect(screen).toContain("STATUS READY 2000");
		expect(screen).not.toContain("normal-");
	});
});
