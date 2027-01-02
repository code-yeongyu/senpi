import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { TerminalNotifier } from "../../../src/core/extensions/builtin/terminal/notify.ts";
import { formatTerminalToolOutput } from "../../../src/core/extensions/builtin/terminal/output-format.ts";
import { MAX_DELIVERED_OUTPUT_CHARS } from "../../../src/core/extensions/builtin/terminal/shared.ts";
import { createPtyBashTool } from "../../../src/core/extensions/builtin/terminal/tools/bash.ts";
import { createBashOutputTool } from "../../../src/core/extensions/builtin/terminal/tools/bash-output.ts";
import { createMonitorTool } from "../../../src/core/extensions/builtin/terminal/tools/monitor.ts";
import { contextFor, firstText, MonitorEventSink, nodeEval, resultText } from "./10316-support.ts";

describe.skipIf(process.platform === "win32")("terminal tools after an ended command", () => {
	const managers: TerminalManager[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.teardown();
	});

	it("a foreground command over 200,000 chars returns the same result, then a later log view shows the dropped tail", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const lines = Array.from(
			{ length: 4000 },
			(_, index) => `row-${String(index).padStart(5, "0")} ${"z".repeat(70)}`,
		);
		const produced = `${lines.join("\n")}\n`;
		const dir = mkdtempSync(join(tmpdir(), "senpi-fg-output-"));
		const scriptPath = join(dir, "produce.mjs");
		writeFileSync(
			scriptPath,
			'for (let i = 0; i < 4000; i++) process.stdout.write("row-" + String(i).padStart(5, "0") + " " + "z".repeat(70) + "\\n");',
		);
		try {
			const context = contextFor(manager);
			const result = await createPtyBashTool(context).execute("fg-big", {
				command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
			});
			const expected = formatTerminalToolOutput(produced);
			expect(result.isError, resultText(result).slice(-400)).toBeFalsy();
			expect(resultText(result)).toBe(expected.text);
			expect(result.details?.truncation).toEqual(expected.truncation);

			const [session] = manager.list();
			if (!session) throw new Error("foreground session is missing");
			const { id, runtime } = session;
			expect(runtime.fullOutput()).toHaveLength(MAX_DELIVERED_OUTPUT_CHARS);
			expect(runtime.totalChars).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);

			const later = await createBashOutputTool(context).execute("later-log", { bash_id: id });
			const laterText = resultText(later);
			expect(laterText).toContain(`[${runtime.totalChars - MAX_DELIVERED_OUTPUT_CHARS} earlier chars dropped]`);
			expect(laterText).toContain("row-03999");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a monitor on a command that ends gets its last lines", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const sink = new MonitorEventSink();
		const context = contextFor(manager, 80, 24, { onMonitorEvent: (event) => sink.push(event) });
		const script =
			'process.stdout.write("FIRST_LINE\\r\\n"); process.stdin.once("data", () => { process.stdout.write("LAST_LINE\\r\\n"); process.exit(0); });';
		const firstLine = sink.waitFor((event) => event.type === "line" && event.line === "FIRST_LINE");
		const started = await createMonitorTool(context).execute("monitor-ending", {
			description: "ending command",
			command: nodeEval(script),
		});
		const bashId = String(started.details?.bash_id ?? "");
		expect(bashId).toMatch(/^bash_\d+$/);
		await firstLine;
		const session = manager.get(bashId);
		if (!session) throw new Error("monitor session is missing");
		const summary = sink.waitFor((event) => event.type === "summary");
		session.session.write("go\n");
		await summary;
		const lines = sink.events.filter((event) => event.type === "line").map((event) => event.line);
		expect(lines).toEqual(["FIRST_LINE", "LAST_LINE"]);
	});

	it("a completion notice alone does not cut the output; the following read still gets everything", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const notices: Array<{ content: string }> = [];
		let onNotice: (() => void) | undefined;
		const noticed = new Promise<void>((resolve) => {
			onNotice = resolve;
		});
		const notifier = new TerminalNotifier({
			sendMessage: (message) => notices.push({ content: message.content }),
			getMode: () => "wake",
			getContext: () => ({ mode: "tui", model: { id: "fixture", api: "anthropic-messages" } }) as never,
		});
		const context = contextFor(manager, 80, 24, {
			onBackgroundExit: (id, view) => {
				notifier.notifyCompletion(id, view);
				onNotice?.();
			},
		});
		const script = [
			'process.stdout.write("EARLY\\r\\n");',
			'process.stdin.once("data", () => {',
			'process.stdout.write("LATE-START\\r\\n");',
			'for (let i = 0; i < 4000; i++) process.stdout.write("line-" + String(i).padStart(5, "0") + " " + "q".repeat(60) + "\\r\\n");',
			'process.stdout.write("LATE-END\\r\\n", () => process.exit(0));',
			"});",
		].join(" ");
		const started = await createPtyBashTool(context).execute("bg-notice", {
			command: nodeEval(script),
			run_in_background: true,
		});
		const bashId = /ID: (bash_\d+)/.exec(firstText(started))?.[1];
		if (!bashId) throw new Error(`background command did not return an id: ${firstText(started)}`);
		const runtime = manager.get(bashId);
		if (!runtime) throw new Error("background session is missing");
		runtime.session.write("go\n");
		await noticed;
		expect(notices).toHaveLength(1);
		expect(notices[0]?.content).toContain("LATE-END");

		const fullBeforeRead = runtime.fullOutput();
		expect(fullBeforeRead.length).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);
		expect(runtime.totalChars).toBe(fullBeforeRead.length);

		const output = createBashOutputTool(context);
		const peek = await output.execute("after-notice", {
			bash_id: bashId,
			filter: "LATE-START|LATE-END",
		});
		const text = firstText(peek);
		expect(text).toContain("LATE-START");
		expect(text).toContain("LATE-END");
		expect(text).not.toContain("earlier chars dropped");

		expect(runtime.fullOutput()).toHaveLength(MAX_DELIVERED_OUTPUT_CHARS);
		expect(runtime.totalChars).toBe(fullBeforeRead.length);
	});
});
