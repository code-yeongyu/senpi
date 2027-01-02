import { afterEach, describe, expect, it } from "vitest";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { SessionOutputBuffer } from "../../../src/core/extensions/builtin/terminal/session-output-buffer.ts";
import {
	MAX_DELIVERED_OUTPUT_CHARS,
	MAX_SESSION_OUTPUT_CHARS,
} from "../../../src/core/extensions/builtin/terminal/shared.ts";
import { createBashOutputTool } from "../../../src/core/extensions/builtin/terminal/tools/bash-output.ts";
import { contextFor, firstText, resultText } from "./10316-support.ts";

const BIG_LINES_SCRIPT = [
	'process.stdout.write("START_MARK\\r\\n");',
	'for (let i = 0; i < 4000; i++) process.stdout.write("line-" + String(i).padStart(5, "0") + " " + "x".repeat(60) + "\\r\\n");',
	'process.stdout.write("END_MARK\\r\\n");',
].join(" ");

describe("SessionOutputBuffer", () => {
	it("retain cuts to the tail while total and dropped keep counting the dropped chars", () => {
		const buffer = new SessionOutputBuffer(MAX_SESSION_OUTPUT_CHARS);
		const text = `${"a".repeat(500_000)}${"b".repeat(100_000)}`;
		buffer.append(text);
		expect(buffer.total).toBe(600_000);
		expect(buffer.dropped).toBe(0);

		buffer.retain(MAX_DELIVERED_OUTPUT_CHARS);

		expect(buffer.text).toHaveLength(MAX_DELIVERED_OUTPUT_CHARS);
		expect(buffer.text).toBe(text.slice(-MAX_DELIVERED_OUTPUT_CHARS));
		expect(buffer.dropped).toBe(600_000 - MAX_DELIVERED_OUTPUT_CHARS);
		expect(buffer.total).toBe(600_000);

		buffer.retain(300_000);
		expect(buffer.text).toHaveLength(MAX_DELIVERED_OUTPUT_CHARS);
		expect(buffer.dropped).toBe(600_000 - MAX_DELIVERED_OUTPUT_CHARS);
	});
});

describe.skipIf(process.platform === "win32")("terminal output of an ended command", () => {
	const managers: TerminalManager[] = [];

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.teardown();
	});

	it("returns everything to a read after exit, then cuts the kept output to its last 100,000 chars", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const { id, runtime } = await manager.create("exited-unread", {
			command: process.execPath,
			args: ["-e", BIG_LINES_SCRIPT],
			cwd: process.cwd(),
			cols: 80,
			rows: 24,
		});
		await runtime.session.waitExit();
		await runtime.screenReleased();
		const full = runtime.fullOutput();
		expect(full.length).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);
		expect(runtime.totalChars).toBe(full.length);

		const output = createBashOutputTool(contextFor(manager));
		const peek = await output.execute("peek", { bash_id: id, filter: "START_MARK|END_MARK" });
		const text = firstText(peek);
		expect(text).toContain("START_MARK");
		expect(text).toContain("END_MARK");
		expect(text).not.toContain("earlier chars dropped");

		expect(runtime.fullOutput()).toBe(full.slice(-MAX_DELIVERED_OUTPUT_CHARS));
		expect(runtime.totalChars).toBe(full.length);
		expect(runtime.readDelta()).toEqual({ text: "", droppedChars: 0 });
	});

	it("keeps only the 100,000-char tail after an exited session is fully read, and says output was dropped", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const { id, runtime } = await manager.create("exited-read", {
			command: process.execPath,
			args: ["-e", BIG_LINES_SCRIPT],
			cwd: process.cwd(),
			cols: 80,
			rows: 24,
		});
		await runtime.session.waitExit();
		await runtime.screenReleased();
		const full = runtime.fullOutput();
		expect(full.length).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);

		const output = createBashOutputTool(contextFor(manager));
		const peek = await output.execute("peek", { bash_id: id });
		const text = resultText(peek);
		expect(text).toContain("END_MARK");
		expect(text).toContain("earlier output dropped");

		const kept = runtime.fullOutput();
		expect(kept).toHaveLength(MAX_DELIVERED_OUTPUT_CHARS);
		expect(kept).toBe(full.slice(-MAX_DELIVERED_OUTPUT_CHARS));
		expect(runtime.totalChars).toBe(full.length);
	});

	it("keeps a running command's output buffer unchanged by a read", async () => {
		const manager = new TerminalManager();
		managers.push(manager);
		const script = `${BIG_LINES_SCRIPT} process.stdin.resume();`;
		const { id, runtime } = await manager.create("still-running", {
			command: process.execPath,
			args: ["-e", script],
			cwd: process.cwd(),
			cols: 80,
			rows: 24,
		});
		await new Promise<void>((resolve) => {
			const unsubscribe = runtime.onOutput((chunk) => {
				if (!runtime.fullOutput().includes("END_MARK")) return;
				unsubscribe();
				resolve();
			});
			if (runtime.fullOutput().includes("END_MARK")) {
				unsubscribe();
				resolve();
			}
		});
		const output = createBashOutputTool(contextFor(manager));
		const peek = await output.execute("peek", { bash_id: id, filter: "START_MARK|END_MARK" });
		const text = firstText(peek);
		expect(text).toContain("START_MARK");
		expect(text).toContain("END_MARK");
		expect(runtime.fullOutput().length).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);
		expect(runtime.totalChars).toBeGreaterThan(MAX_DELIVERED_OUTPUT_CHARS);
	});
});
