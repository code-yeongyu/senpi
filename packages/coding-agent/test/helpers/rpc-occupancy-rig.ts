import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type {
	CreateAgentSessionRuntimeFactory,
	CreateAgentSessionRuntimeResult,
} from "../../src/core/agent-session-runtime.ts";
import { errorCode } from "../../src/core/extensions/builtin/terminal/lease-file.ts";
import { isSessionBusySnapshot } from "../../src/core/session-activity.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import type { MultiSessionHostOptions } from "../../src/modes/rpc/multi-session-host.ts";
import * as multiSessionHost from "../../src/modes/rpc/multi-session-host.ts";
import {
	type RpcBindingFactory,
	type RpcSessionIdlePolicy,
	SessionCommandRouter,
} from "../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../src/modes/rpc/session-registry.ts";
import { fakeSessionBase } from "./fake-session-base.ts";

/** Mirrors the real session-owned activity sources the sweep must respect. */
export interface FakeRuntimeState {
	isStreaming: boolean;
	isBashRunning: boolean;
	isCompacting: boolean;
	hasSessionWork: boolean;
	/** Stands in for a background terminal job (published wake source). */
	hasBackgroundJob: boolean;
	runtimeDisposals: number;
}

/**
 * Ends the sessions a test opened, the way the host does at shutdown. A session still held when its directory is
 * deleted gets its holder record put back (`session-holder-republish.ts`), and a put-back that lands while the delete
 * is still running fails it with ENOTEMPTY (#8606), so every hold is released before any directory goes.
 */
const teardowns: Array<() => Promise<void>> = [];

/**
 * Ends every session a bare registry still lists. `close` releases one attachment and the runtime ends only with the
 * last (`beginSessionClose`), so a row attached N times takes N closes; an unattached live entry still takes one.
 */
export function closeRegistryOnTeardown(registry: RpcSessionRegistry): void {
	teardowns.push(async () => {
		for (const { sessionId, attachments } of registry.list()) {
			for (let close = 0; close < Math.max(1, attachments); close += 1) await registry.close(sessionId);
		}
		expect(registry.list()).toEqual([]);
	});
}

async function holderRecords(dir: string): Promise<string[]> {
	const names = await readdir(join(dir, "session-holders"), { recursive: true }).catch((cause: unknown) => {
		if (errorCode(cause) === "ENOENT") return [];
		throw cause;
	});
	return names.filter((name) => name.endsWith(".json"));
}

/**
 * Release is synchronous (the record and its emptied directories go before `close` resolves), so the holder check is
 * exact: a test that leaves a session held fails here, not by losing a race to the put-back under load.
 */
export function useOccupancyLifecycle(): { tempDir: () => Promise<string> } {
	const directories: string[] = [];
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(async () => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		const dirs = directories.splice(0);
		try {
			for (const teardown of teardowns.splice(0).reverse()) await teardown();
			for (const dir of dirs) expect(await holderRecords(dir)).toEqual([]);
		} finally {
			await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
		}
	});
	return {
		tempDir: async () => {
			const dir = await mkdtemp(join(tmpdir(), "senpi-rpc-occupancy-"));
			directories.push(dir);
			return dir;
		},
	};
}

export function createRuntimeFactory(): {
	createRuntime: CreateAgentSessionRuntimeFactory;
	states: FakeRuntimeState[];
} {
	const states: FakeRuntimeState[] = [];
	const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
		await new ProjectTrustStore(options.agentDir).set(options.cwd, true);
		const state: FakeRuntimeState = {
			isStreaming: false,
			isBashRunning: false,
			isCompacting: false,
			hasSessionWork: false,
			hasBackgroundJob: false,
			runtimeDisposals: 0,
		};
		states.push(state);
		const flagValues = new Map<string, boolean | string>();
		return {
			session: {
				...fakeSessionBase(options),
				isFastModeActive: () => false,
				agent: { state: { messages: [] } },
				getContextUsage: () => undefined,
				favoriteModels: [],
				scopedModels: [],
				get isStreaming() {
					return state.isStreaming;
				},
				get isBashRunning() {
					return state.isBashRunning;
				},
				// Composed through the production predicate so this fake cannot drift
				// from the contract the real AgentSession exposes.
				get isSessionBusy() {
					return isSessionBusySnapshot({
						isStreaming: state.isStreaming,
						isBashRunning: state.isBashRunning,
						isCompacting: state.isCompacting,
						hasSessionWork: state.hasSessionWork,
						hasActiveWakeSource: state.hasBackgroundJob,
					});
				},
				// Records flags like ExtensionRunner: an attach and a runtime replacement set the permission preset here.
				extensionRunner: {
					hasHandlers: () => false,
					emitBusEvent: () => {},
					emit: async () => {},
					setFlagValue: (name: string, value: boolean | string) => flagValues.set(name, value),
					getFlagValues: () => new Map(flagValues),
				},
				abort: async () => {},
				abortForHostShutdown: async () => {},
				abortBash: () => {},
				waitForIdle: async () => {},
				dispose: () => {
					state.runtimeDisposals += 1;
				},
				messages: [],
				pendingMessageCount: 0,
			},
			services: { cwd: options.cwd, agentDir: options.agentDir },
			diagnostics: [],
		} as unknown as CreateAgentSessionRuntimeResult;
	};
	return { createRuntime, states };
}

/** Minimal binding stand-in: routing goes nowhere, disposal stays observable. */
export function fakeBindingFactory(onDispose?: () => void, onCancelUiRequests?: () => void): RpcBindingFactory {
	return async () => ({
		handle: async () => {},
		dispose: async () => {
			onDispose?.();
		},
		cancelPendingExtensionUiRequests: () => {
			onCancelUiRequests?.();
		},
	});
}

export function recordingWriter(): { writer: SessionEventWriter; records: Array<Record<string, unknown>> } {
	const records: Array<Record<string, unknown>> = [];
	const writer = new SessionEventWriter(
		(chunk) => records.push(JSON.parse(chunk) as Record<string, unknown>),
		(flush) => flush(),
	);
	return { writer, records };
}

export interface RouterRig {
	router: SessionCommandRouter;
	registry: RpcSessionRegistry;
	writer: SessionEventWriter;
	records: Array<Record<string, unknown>>;
	/** `router.dispose()`, once: the teardown calls it again after a test that disposed the router itself. */
	dispose: () => Promise<void>;
	bindingDisposals: () => number;
	uiRequestsCancelled: () => number;
}

export function createRouterRig(
	dir: string,
	createRuntime: CreateAgentSessionRuntimeFactory,
	idle?: RpcSessionIdlePolicy,
): RouterRig {
	const { writer, records } = recordingWriter();
	let bindingDisposals = 0;
	let uiRequestsCancelled = 0;
	const registry = new RpcSessionRegistry({ agentDir: dir, createRuntime });
	const router = new SessionCommandRouter(
		registry,
		writer,
		{ cwd: dir },
		fakeBindingFactory(
			() => {
				bindingDisposals += 1;
			},
			() => {
				uiRequestsCancelled += 1;
			},
		),
		{},
		idle,
	);
	let disposed: Promise<void> | undefined;
	const dispose = (): Promise<void> => {
		disposed ??= router.dispose();
		return disposed;
	};
	teardowns.push(dispose);
	return {
		router,
		registry,
		writer,
		records,
		dispose,
		bindingDisposals: () => bindingDisposals,
		uiRequestsCancelled: () => uiRequestsCancelled,
	};
}

type HostCoreFactory = (
	options: MultiSessionHostOptions,
	writer: SessionEventWriter,
	capabilities?: string[],
	idle?: {
		now?: () => number;
		idleEvictionMs?: number;
		emptyExitMs?: number;
		onEmptyExit?: () => void;
	},
) => {
	router: { dispose: () => Promise<void> };
	handle: (line: string) => Promise<void>;
	machineOps: { dispose: () => Promise<void> };
};

/**
 * Resolved through a namespace import so the pre-fix state (no export yet)
 * fails these suites as per-test TypeErrors instead of a module-load error.
 */
const createHostCore = (multiSessionHost as unknown as { createHostCore?: HostCoreFactory }).createHostCore;

export function startHostCore(...args: Parameters<HostCoreFactory>): { handle: (line: string) => Promise<void> } {
	if (typeof createHostCore !== "function") {
		throw new Error("createHostCore is not exported from multi-session-host.ts");
	}
	const { router, handle, machineOps } = createHostCore(...args);
	teardowns.push(async () => {
		await router.dispose();
		await machineOps.dispose();
	});
	return { handle };
}

export function openedSessionId(records: Array<Record<string, unknown>>): string {
	const sessionId = records.findLast(
		(record) => record.command === "open_session" && record.success !== false,
	)?.sessionId;
	if (typeof sessionId !== "string") throw new Error("open_session did not emit a routing handle");
	return sessionId;
}
