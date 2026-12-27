import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyLease } from "../../../src/core/extensions/builtin/terminal/manifest-lease.ts";
import { processBootAtMs } from "../../../src/core/extensions/builtin/terminal/process-identity.ts";
import { readProcessStartMs } from "../../../src/core/extensions/builtin/terminal/process-start-probe.ts";
import { stopSessionHolders } from "../../../src/core/foreign-session-holders.ts";
import { liveSessionHolders } from "../../../src/core/session-holders.ts";
import { encodedSessionId } from "../../../src/core/session-sidecar-store.ts";
import { resolvePidFileOwnership } from "../../../src/modes/rpc/host-ensure-stop.ts";
import { processIsLive } from "../../../src/utils/process-identity.ts";
import { recordExactStart } from "../../../src/utils/process-start-identity.ts";
import { startSessionHolder } from "./issue-2951-holder-support.ts";

const id = "9680-session";
let root: string;
let file: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-9680-"));
	file = join(root, "session.jsonl");
	await writeFile(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp: new Date(0).toISOString() })}\n`,
	);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const recordOf = (pid: number) => join(root, "session-holders", encodedSessionId(id), `${pid}.json`);
const read = async (pid: number) => JSON.parse(await readFile(recordOf(pid), "utf8"));
const holderPids = async () => (await liveSessionHolders(file, id)).map(({ pid }) => pid);

/** What the record says about a holder that started before the clock was set forward by `seconds`. */
async function setClock(pid: number, seconds: number, stamped: boolean): Promise<void> {
	const { exactStart, ...record } = await read(pid);
	const before = {
		...record,
		bootAtMs: record.bootAtMs - seconds * 1000,
		processStartedAtMs: record.processStartedAtMs - seconds * 1000,
		...(stamped && { exactStart }),
	};
	await writeFile(recordOf(pid), JSON.stringify(before));
}

async function stranger() {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	await once(child, "spawn");
	const exited = once(child, "exit");
	if (child.pid === undefined) throw new Error("no process");
	return {
		pid: child.pid,
		async [Symbol.asyncDispose]() {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

// Linux derives a start time from the wall clock, so setting the clock moves it. macOS and Windows keep it.
describe.runIf(process.platform === "linux")("a session's holder after the clock was set (senpi#9680)", () => {
	it.each(
		[5, 60, -5, 200].flatMap((seconds) => [
			{ seconds, stamped: true },
			{ seconds, stamped: false },
		]),
	)("is still its holder after $seconds s (record with a start stamp: $stamped)", async ({ seconds, stamped }) => {
		await using holder = await startSessionHolder(file, id, root);
		await setClock(holder.pid, seconds, stamped);

		expect(await holderPids()).toEqual([holder.pid]);
		expect(await read(holder.pid)).toMatchObject({ pid: holder.pid });
	});

	it.each([5, 60, -5, 200])("keeps a terminal's lease and a stopping host after %s s", async (seconds) => {
		await using owner = await stranger();
		const observed = await readProcessStartMs(owner.pid);
		const bootAtMs = await processBootAtMs();
		if (observed === undefined) throw new Error("no start time");
		const before = {
			pid: owner.pid,
			startedAtMs: observed,
			processStartedAtMs: observed - seconds * 1000,
			bootAtMs: bootAtMs - seconds * 1000,
		};
		const stamp = recordExactStart(owner.pid);
		const self = { pid: process.pid, bootAtMs, processStartedAtMs: 0 };

		expect(await classifyLease(before, self, { readProcessStartMs })).toBe("live-foreign");
		expect(await classifyLease({ ...before, ...stamp }, self, { readProcessStartMs })).toBe("live-foreign");
		const host = { pid: owner.pid, processStartTime: new Date(before.processStartedAtMs).toISOString(), ...stamp };
		expect(await resolvePidFileOwnership(host)).toBe("owns");
	});

	it("is gone when its pid belongs to another process or its record is from another boot", async () => {
		await using holder = await startSessionHolder(file, id, root);
		await using other = await stranger();
		const record = await read(holder.pid);
		const [, boot, ticks] = record.exactStart.split(":");

		await writeFile(recordOf(other.pid), JSON.stringify({ ...record, pid: other.pid }));
		expect(await holderPids()).toEqual([holder.pid]);

		await writeFile(recordOf(holder.pid), JSON.stringify({ ...record, exactStart: `linux:${boot}-other:${ticks}` }));
		expect(await holderPids()).toEqual([]);
	});
});

describe("taking over a session (senpi#9857)", () => {
	it.each([true, false])("stops the process that holds it (record with a start stamp: %s)", async (stamped) => {
		await using holder = await startSessionHolder(file, id, root);
		const { exactStart: _stamp, ...unstamped } = await read(holder.pid);
		// The holder publishes what it wrote itself, so an older build's record is written by an older build only.
		if (!stamped) await writeFile(recordOf(holder.pid), JSON.stringify(unstamped));

		expect(await stopSessionHolders(file, [{ pid: holder.pid, cwd: root }])).toBe(true);
		expect(processIsLive(holder.pid)).toBe(false);
	});

	// Suspended, so that it can't answer: SIGSTOP exists on Linux and macOS.
	it.skipIf(process.platform === "win32")(
		"still finds a holder whose record an interrupted take-over left aside",
		async () => {
			await using holder = await startSessionHolder(file, id, root);
			const { exactStart: _stamp, ...unstamped } = await read(holder.pid);
			process.kill(holder.pid, "SIGSTOP");
			const aside = `${recordOf(holder.pid)}.asked`;
			try {
				await writeFile(aside, JSON.stringify(unstamped));
				await rm(recordOf(holder.pid));

				expect(await holderPids()).toEqual([holder.pid]);
				expect(await stopSessionHolders(file, [{ pid: holder.pid, cwd: root }])).toBe(false);
				expect(await read(holder.pid)).toEqual(unstamped);
				await expect(readFile(aside, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
				await writeFile(aside, JSON.stringify(unstamped));
			} finally {
				process.kill(holder.pid, "SIGCONT");
			}
			await holder.stop();
			await expect(readFile(aside, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it("sends nothing to a process that only wears the holder's pid, and leaves the record", async () => {
		await using holder = await startSessionHolder(file, id, root);
		await using other = await stranger();
		const { exactStart: _stamp, ...record } = await read(holder.pid);
		await holder.stop();
		const left = JSON.stringify({ ...record, pid: other.pid });
		await mkdir(dirname(recordOf(other.pid)), { recursive: true });
		await writeFile(recordOf(other.pid), left);

		expect(await stopSessionHolders(file, [{ pid: other.pid, cwd: root }])).toBe(false);
		expect(processIsLive(other.pid)).toBe(true);
		expect(await readFile(recordOf(other.pid), "utf8")).toBe(left);
	});
});
