import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { namesHostOf, provesHost } from "../../../src/modes/rpc/host-signal-proof.ts";
import { stopAllHosts, stopHost } from "../../../src/modes/rpc/host-stop.ts";
import { recordExactStart } from "../../../src/utils/process-exact-start.ts";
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

async function start(...args: string[]): Promise<{ child: ChildProcess; pid: number; record: DaemonPidFile }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)", "--", ...args], { stdio: "ignore" });
	children.push(child);
	await once(child, "spawn");
	const pid = child.pid as number;
	const processStartTime = (await readProcessStartTime(pid, process.platform, 5_000)) ?? null;
	return { child, pid, record: { pid, processStartTime, ...recordExactStart(pid) } };
}

const asSupervisor = () =>
	start("--internal-rpc-host-supervisor", "--socket", socket, "--session-runtime", "in-process");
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
		const other = await start();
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

	it("proves a record of an older build by the host's command line, and refuses any other process", async () => {
		const host = await asSupervisor();
		const other = await start();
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
	const never = async () => {
		throw new Error("not asked");
	};

	it("tells two Windows processes apart that started within the same second", async () => {
		const record = { pid: process.pid, processStartTime: "134112345678901230" };
		const startedAt = (start: string) => ({ startTime: async () => start, commandLine: never });

		expect(await provesHost(record, socket, startedAt("134112345678901230"))).toBe(true);
		expect(await provesHost(record, socket, startedAt("134112345678901240"))).toBe(false);
	});

	it("compares the kernel's start stamp where a record has one", async () => {
		const started = "Sun Dec 27 03:00:00 2026 UTC";
		const record = { pid: process.pid, processStartTime: started, exactStart: "darwin:1798340400.000100" };
		const probes = (stamp: string) => ({
			startTime: async () => started,
			exactStart: () => stamp,
			commandLine: never,
		});

		expect(await provesHost(record, socket, probes("darwin:1798340400.000100"))).toBe(true);
		expect(await provesHost(record, socket, probes("darwin:1798340400.000101"))).toBe(false);
	});

	it.each([
		["omo --internal-rpc-host-supervisor --socket /run/a b/rpc.sock --owner-fd 3 --session-runtime in-process", true],
		["omo --internal-rpc-host-supervisor --bind /run/x.next-5 --socket /run/a b/rpc.sock", true],
		["omo --internal-rpc-host-supervisor --socket /run/other.sock --bind /run/a b/rpc.sock", false],
		["omo --mode rpc --multi-session --listen unix:/run/a b/rpc.sock --session-runtime in-process", true],
		["omo --mode rpc --multi-session --listen unix:///run/a b/rpc.sock", true],
		["omo --mode rpc --multi-session --listen unix:/run/a b/rpc.sock.other", false],
		["omo --mode rpc --multi-session --listen unix:/run/other.sock", false],
		["omo --mode rpc --listen unix:/run/a b/rpc.sock", false],
		["tail -f /run/a b/rpc.sock", false],
	])("reads the host of an endpoint from %j: %s", (commandLine, expected) => {
		expect(namesHostOf(commandLine, "/run/a b/rpc.sock")).toBe(expected);
	});
});
