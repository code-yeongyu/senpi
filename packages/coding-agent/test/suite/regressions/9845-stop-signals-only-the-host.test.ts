import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { provesHost } from "../../../src/modes/rpc/host-signal-proof.ts";
import { stopAllHosts, stopHost } from "../../../src/modes/rpc/host-stop.ts";
import { announceStopIntent, readStopIntent, writeStopIntent } from "../../../src/modes/rpc/host-stop-intent.ts";
import { recordExactStart } from "../../../src/utils/process-start-identity.ts";
import { type DaemonPidFile, readProcessStartTime } from "../../../src/utils/process-identity.ts";

// senpi#9845: `host stop` signals only the process that is provably the host its registration names.
let root: string;
let socket: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-9845-"));
	socket = join(root, "rpc.sock");
});
afterEach(async () => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	await rm(root, { recursive: true, force: true });
});

async function start(errorOutput: number | "ignore" = "ignore"): Promise<{
	child: ChildProcess;
	pid: number;
	record: DaemonPidFile;
}> {
	// As every host under Node does, it overwrites the command line another process can read.
	const script = "process.title = 'senpi'; setInterval(() => {}, 1 << 30)";
	const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", errorOutput] });
	children.push(child);
	await once(child, "spawn");
	const pid = child.pid as number;
	const processStartTime = (await readProcessStartTime(pid, process.platform, 5_000)) ?? null;
	return { child, pid, record: { pid, processStartTime, ...recordExactStart(pid) } };
}

/**
 * A process the kernel stamped later than `earlier`. Two starts can share one tick of the kernel's clock, 10 ms on Linux;
 * a reused pid cannot, because the first process has to end before its pid is handed out again.
 */
async function startAfter(earlier: DaemonPidFile): ReturnType<typeof start> {
	const next = await start();
	const sameStamp = earlier.exactStart !== undefined && next.record.exactStart === earlier.exactStart;
	return sameStamp ? startAfter(earlier) : next;
}

/** Started the way every build starts a host: its error output is the log of its endpoint. */
async function startWithLog(log = createHostDaemonPaths({ socket, agentDir: root }).stderrLog) {
	await mkdir(dirname(log), { recursive: true });
	const file = await open(log, "a");
	try {
		return await start(file.fd);
	} finally {
		await file.close();
	}
}

const alive = ({ child }: { child: ChildProcess }) => child.exitCode === null && child.signalCode === null;

async function register(record: DaemonPidFile): Promise<void> {
	await writeHostRegistration(createHostDaemonPaths({ socket, agentDir: root }), {
		socket,
		instanceId: "host",
		generation: 1,
		record,
		launchProfileId: "test",
	});
}

const stopImmediately = () => stopHost({ socket, agentDir: root, force: true, immediate: true, timeoutMs: 500 });
const stopAll = () => stopAllHosts({ socket, agentDir: root, force: true, timeoutMs: 500 });

describe.skipIf(process.platform === "win32")("host stop (senpi#9845)", () => {
	it.each([
		["--force --immediate", stopImmediately, { action: "refuse", reason: "unknown_owner" }],
		["--force --all", stopAll, { action: "stopped_all", stopped: [] }],
	])("%s leaves another process alone that wears the pid of a host that is gone", async (_name, stop, answer) => {
		const host = await start();
		const other = await startAfter(host.record);
		await register({ ...host.record, pid: other.pid });

		expect(await stop()).toMatchObject(answer);
		expect(alive(other)).toBe(true);
	});

	it.each([
		["--force --immediate", stopImmediately],
		["--force --all", stopAll],
	])("%s ends a host that does not answer", async (_name, stop) => {
		const host = await start();
		const exited = once(host.child, "exit");
		await register(host.record);

		await stop();

		expect((await exited)[1]).toBe("SIGTERM");
	});

	it("proves a record of an older build by the log the host writes, and refuses any other process", async () => {
		const host = await startWithLog();
		const other = await startWithLog(join(root, "another-endpoint", "stderr.log"));
		const { exactStart: _host, ...oldHost } = host.record;
		const { exactStart: _other, ...oldOther } = other.record;

		await register(oldOther);
		expect(await stopImmediately()).toMatchObject({ action: "refuse", reason: "unknown_owner" });
		expect(alive(other)).toBe(true);

		const exited = once(host.child, "exit");
		await register(oldHost);
		expect(await stopImmediately()).toMatchObject({ action: "stopped", pid: host.pid });
		expect((await exited)[1]).toBe("SIGTERM");
	});
});

describe("the proof before a signal (senpi#9845)", () => {
	const log = "/nowhere/stderr.log";
	const never = async () => {
		throw new Error("not asked");
	};

	it("tells two Windows processes apart that started within the same second", async () => {
		const record = { pid: process.pid, processStartTime: "134112345678901230" };
		const startedAt = (start: string) => ({ startTime: async () => start, writesLog: never });

		expect(await provesHost(record, log, startedAt("134112345678901230"))).toBe(true);
		expect(await provesHost(record, log, startedAt("134112345678901240"))).toBe(false);
	});

	it("compares the kernel's start stamp where a record has one", async () => {
		const started = "Sun Dec 27 03:00:00 2026 UTC";
		const record = { pid: process.pid, processStartTime: started, exactStart: "darwin:1798340400.000100" };
		const probes = (stamp: string) => ({
			startTime: async () => started,
			exactStart: () => stamp,
			writesLog: never,
		});

		expect(await provesHost(record, log, probes("darwin:1798340400.000100"))).toBe(true);
		expect(await provesHost(record, log, probes("darwin:1798340400.000101"))).toBe(false);
	});

	it("goes by the kernel's stamp alone after the clock was set", async () => {
		const record = {
			pid: process.pid,
			processStartTime: "Sun Dec 27 03:00:00 2026 UTC",
			exactStart: "linux:boot:100",
		};
		const startTime = async () => "Sun Dec 27 05:00:00 2026 UTC";

		expect(await provesHost(record, log, { startTime, exactStart: () => "linux:boot:100", writesLog: never })).toBe(
			true,
		);
	});

	it("reads the start of a live Windows process again when a read fails", async () => {
		const record = { pid: process.pid, processStartTime: "134112345678901230" };
		const answers: (() => string)[] = [
			() => {
				throw new Error("the query timed out");
			},
			() => record.processStartTime,
		];
		const startTime = async () => answers.shift()?.();

		expect(await provesHost(record, log, { startTime, writesLog: never })).toBe(true);
		expect(await provesHost(record, log, { startTime: never, writesLog: never })).toBe(false);
	});

	it("does not prove a host whose log is gone", async () => {
		const started = await readProcessStartTime(process.pid);

		expect(await provesHost({ pid: process.pid, processStartTime: started ?? null }, log)).toBe(false);
	});

	it("asks for the log where this runtime cannot read the stamp", async () => {
		const started = "Sun Dec 27 03:00:00 2026 UTC";
		const record = { pid: process.pid, processStartTime: started, exactStart: "darwin:1798340400.000100" };
		const probes = (writes: boolean) => ({
			startTime: async () => started,
			exactStart: () => undefined,
			writesLog: async (_pid: number, asked: string) => writes && asked === log,
		});

		expect(await provesHost(record, log, probes(true))).toBe(true);
		expect(await provesHost(record, log, probes(false))).toBe(false);
	});
});

describe("the announcement of a stop that is refused (senpi#9845)", () => {
	const intent = (reason: string, at: string) => ({
		sender: { pid: process.pid, kind: "stop" as const },
		targetPid: 1,
		reason,
		signal: "SIGTERM",
		at,
	});
	const generation = async () => {
		const paths = generationPaths(createHostDaemonPaths({ socket, agentDir: root }), "host");
		await mkdir(paths.dir, { recursive: true });
		return paths;
	};
	const now = () => new Date().toISOString();

	it("gives back what was there before", async () => {
		const paths = await generation();
		await writeStopIntent(paths, intent("earlier", now()));

		const retract = await announceStopIntent(paths, intent("operator_stop", now()));
		expect((await readStopIntent(paths))?.reason).toBe("operator_stop");
		await retract();

		expect((await readStopIntent(paths))?.reason).toBe("earlier");
	});

	it("leaves nothing behind where nothing was, and leaves alone what somebody wrote since", async () => {
		const paths = await generation();
		await (
			await announceStopIntent(paths, intent("operator_stop", now()))
		)();
		expect(await readStopIntent(paths)).toBeUndefined();

		const retract = await announceStopIntent(paths, intent("operator_stop", now()));
		await writeStopIntent(paths, intent("later", now()));
		await retract();
		expect((await readStopIntent(paths))?.reason).toBe("later");
	});
});
