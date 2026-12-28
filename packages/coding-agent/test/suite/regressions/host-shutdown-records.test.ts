// The supervisor's shutdown record: the reason is kept on the state, the activity observer stops, a failed shutdown
// waits for the child's exit record before exiting, and a finished child that does not exit on its own is ended.
import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HostAdmission } from "../../../src/modes/rpc/host-admission.ts";
import {
	createDaemonDirectories,
	createHostDaemonPaths,
	generationPaths,
} from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { SupervisorActivity } from "../../../src/modes/rpc/host-lifecycle-activity.ts";
import { SupervisorDrain } from "../../../src/modes/rpc/host-lifecycle-drain.ts";
import {
	endFinishedChild,
	performShutdown,
	type SupervisorState,
} from "../../../src/modes/rpc/host-lifecycle-shutdown.ts";
import { CHILD_STOP_TIMEOUT_MS } from "../../../src/modes/rpc/host-stop-intent.ts";

const realSetTimeout = setTimeout;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function pump(): Promise<void> {
	await vi.advanceTimersByTimeAsync(100);
	await new Promise<void>((resolve) => {
		realSetTimeout(resolve, 0);
	});
}

async function settle(stopped: Promise<"exited">): Promise<void> {
	let settled = false;
	void stopped.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let advanced = 0; advanced < 60_000 && !settled; advanced += 100) await pump();
	if (!settled) throw new Error("shutdown did not settle");
	await expect(stopped).resolves.toBe("exited");
}

function stampChild(
	child: ChildProcess,
	fields: { readonly pid?: number; readonly signalCode?: NodeJS.Signals },
): void {
	for (const [key, value] of Object.entries(fields))
		Object.defineProperty(child, key, { value, configurable: true, writable: true });
}

function standInChild(pid: number): ChildProcess {
	const child = new ChildProcess();
	stampChild(child, { pid });
	return child;
}

async function startShutdown(
	options: { readonly throwFromDrain?: boolean; readonly holdExitRecord?: boolean; readonly childGone?: boolean } = {},
) {
	const root = await mkdtemp(join(tmpdir(), "host-shutdown-records-"));
	const paths = createHostDaemonPaths({ socket: join(root, "rpc.sock"), agentDir: root });
	const generation = generationPaths(paths, "shutdown-records");
	await createDaemonDirectories(paths);
	await mkdir(generation.dir, { recursive: true });
	await writeHostRegistration(paths, {
		record: { pid: process.pid, processStartTime: null },
		socket: paths.socket,
		instanceId: "shutdown-records",
		generation: 0,
		launchProfileId: "shutdown-records-test",
	});
	const childPid = 2_147_483_647;
	const child = standInChild(childPid);
	const exitRecord = Promise.withResolvers<void>();
	const state: SupervisorState = {
		shuttingDown: false,
		shutdownReason: undefined,
		childExitRecorded: options.holdExitRecord ? exitRecord.promise : Promise.resolve(),
		startupComplete: Promise.resolve(),
		publicSocketOwned: false,
		publicSocketIdentity: undefined,
		endpointReplaced: false,
		childGone: options.childGone === true,
	};
	const activity = new SupervisorActivity({
		idleExitMs: Infinity,
		internalSocket: join(root, "internal.sock"),
		instanceId: "shutdown-records",
		settled: () => state.shuttingDown,
	});
	const drain = new SupervisorDrain(child, () => state.shuttingDown);
	if (options.throwFromDrain) {
		vi.spyOn(drain, "stop").mockImplementation(() => {
			throw new Error("drain stop failed");
		});
	}
	const stopObserver = vi.spyOn(activity, "stopObserver");
	const admission = new HostAdmission({
		protocolVersion: 1,
		serverVersion: "test",
		capabilities: [],
		instanceId: "shutdown-records",
	});
	const exit = new Error("observed supervisor exit");
	const exitProcess = vi.spyOn(process, "exit").mockImplementation(() => {
		throw exit;
	});
	const signals: string[] = [];
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		signals.push(typeof signal === "string" ? signal : "SIGTERM");
		if (pid === childPid && signal === "SIGKILL")
			queueMicrotask(() => {
				stampChild(child, { signalCode: "SIGKILL" });
				child.emit("exit", null, "SIGKILL");
			});
		return true;
	});
	vi.useFakeTimers();
	const stopped = performShutdown(
		{
			paths,
			generation,
			instanceId: "shutdown-records",
			publicSocket: paths.socket,
			server: createServer(),
			internalDir: undefined,
			child,
			identity: { pid: child.pid, presence: async () => "ours" as const },
			activity,
			drain,
			admission,
			state,
			stopWatchers: vi.fn(),
		},
		"signal:SIGTERM",
		143,
	).catch((cause: unknown) => {
		if (cause !== exit) throw cause;
		return "exited" as const;
	});
	cleanups.push(async () => {
		exitRecord.resolve();
		await settle(stopped).catch(() => undefined);
		activity.stopObserver();
		await rm(root, { recursive: true, force: true });
	});
	return { state, stopObserver, exitProcess, signals, stopped, exitRecord, child, generation };
}

it("records the shutdown reason on the state and stops the activity observer", async () => {
	const rig = await startShutdown();

	await settle(rig.stopped);

	expect(rig.state.shutdownReason).toBe("signal:SIGTERM");
	expect(rig.stopObserver).toHaveBeenCalledTimes(1);
});

it("sends no signal to a child already proven gone", async () => {
	const rig = await startShutdown({ childGone: true });

	await settle(rig.stopped);

	expect(rig.signals).toEqual([]);
	expect(existsSync(rig.generation.stopIntentFile)).toBe(false);
});

it("waits for the child exit record before exiting after a failed shutdown", async () => {
	const rig = await startShutdown({ throwFromDrain: true, holdExitRecord: true });

	for (let step = 0; step < 200 && !rig.signals.includes("SIGKILL"); step++) await pump();
	for (let step = 0; step < 5; step++) await pump();
	expect(rig.signals).toEqual(["SIGTERM", "SIGKILL"]);
	expect(rig.exitProcess).not.toHaveBeenCalled();

	rig.exitRecord.resolve();
	await settle(rig.stopped);
	expect(rig.exitProcess).toHaveBeenCalledWith(1);
});

it("ends a finished child that does not exit on its own", async () => {
	vi.useFakeTimers();
	const childPid = 2_147_483_645;
	const child = standInChild(childPid);
	const state: SupervisorState = {
		shuttingDown: false,
		shutdownReason: undefined,
		childExitRecorded: Promise.resolve(),
		startupComplete: Promise.resolve(),
		publicSocketOwned: false,
		publicSocketIdentity: undefined,
		endpointReplaced: false,
		childGone: false,
	};
	const signals: string[] = [];
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		signals.push(typeof signal === "string" ? signal : "SIGTERM");
		if (pid === childPid && signal === "SIGKILL")
			queueMicrotask(() => {
				stampChild(child, { signalCode: "SIGKILL" });
				child.emit("exit", null, "SIGKILL");
			});
		return true;
	});

	endFinishedChild(
		{ child, identity: { pid: childPid, presence: async () => "ours" as const }, state },
		{ pid: childPid, exitCode: 0, nonce: "finished" },
	);
	await vi.advanceTimersByTimeAsync(CHILD_STOP_TIMEOUT_MS);
	await vi.advanceTimersByTimeAsync(0);

	expect(state.endedAfterFinish).toBe(0);
	expect(signals).toEqual(["SIGKILL"]);
});
