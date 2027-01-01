import type { ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { waitForChildProcess } from "@code-yeongyu/senpi-machine-ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression test for https://github.com/earendil-works/pi/issues/5303
 *
 * waitForChildProcess armed a fixed grace timer on `exit` and destroyed the
 * stdio streams when it fired. When a short-lived detached descendant kept the
 * stdout pipe open, `close` never fired, so that timer was the only thing that
 * resolved the wait, and any output written more than 100ms after exit was
 * binned. In practice every git commit whose pre-commit hook runs lint-staged
 * came back truncated mid-listr2 output, read by the model as a hang.
 *
 * The fix re-arms the grace on each chunk, so an actively writing pipe keeps us
 * reading while a genuinely idle held-open handle still releases after the
 * grace elapses. Both behaviours are covered below with virtual time so host
 * load cannot reorder a real subprocess's writes and the grace timer.
 */
describe("issue #5303 bash output truncation past exit", () => {
	function createChild(): ChildProcessByStdio<null, PassThrough, PassThrough> {
		return Object.assign(new EventEmitter(), {
			stdin: null,
			stdout: new PassThrough(),
			stderr: new PassThrough(),
		}) as unknown as ChildProcessByStdio<null, PassThrough, PassThrough>;
	}

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("captures output emitted after exit while a descendant holds stdout open", async () => {
		const child = createChild();
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		let resolved = false;
		const waiting = waitForChildProcess(child).then((exitCode) => {
			resolved = true;
			return exitCode;
		});

		child.stdout.write("HEAD\n");
		child.emit("exit", 0, null);
		for (let index = 1; index <= 6; index++) {
			await vi.advanceTimersByTimeAsync(50);
			child.stdout.write(`TICK${index}\n`);
		}
		await vi.advanceTimersByTimeAsync(249);
		expect(resolved).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await waiting).toBe(0);
		expect(output).toContain("HEAD");
		expect(output).toContain("TICK6");
	});

	it("resolves within a second beside a descendant that never stops printing, and leaves its pipe open (senpi#10202)", async () => {
		const child = createChild();
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		const waiting = waitForChildProcess(child);
		child.stdout.write("DONE\n");
		child.emit("exit", 7, null);
		const printer = setInterval(() => child.stdout.write("TICK\n"), 50);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(await waiting).toBe(7);
		expect(output.startsWith("DONE\nTICK\n")).toBe(true);
		const answered = output;
		await vi.advanceTimersByTimeAsync(500);
		clearInterval(printer);
		expect(child.stdout.destroyed).toBe(false);
		expect(child.stdout.readableLength).toBe(0);
		expect(output).toBe(answered);
	});

	it("keeps the pipes of the last 128 waits open, and lets the oldest go beyond that", async () => {
		const children = Array.from({ length: 70 }, createChild);
		const waits = children.map((child) => waitForChildProcess(child));
		for (const child of children) child.emit("exit", 0, null);
		await vi.advanceTimersByTimeAsync(250);
		await Promise.all(waits);

		const closed = children.map((child) => [child.stdout.destroyed, child.stderr.destroyed]);
		expect(closed.slice(0, 6).flat()).not.toContain(false);
		expect(closed.slice(6).flat()).not.toContain(true);
		for (const child of children) child.stdout.destroy();
		for (const child of children) child.stderr.destroy();
	});

	it("resolves after the grace when a descendant holds stdout open but stays quiet", async () => {
		const child = createChild();
		let resolved = false;
		const waiting = waitForChildProcess(child).then((exitCode) => {
			resolved = true;
			return exitCode;
		});

		child.stdout.write("DONE\n");
		child.emit("exit", 0, null);
		await vi.advanceTimersByTimeAsync(249);
		expect(resolved).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await waiting).toBe(0);
	});
});
