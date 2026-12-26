import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
	createRouterRig,
	createRuntimeFactory,
	fakeBindingFactory,
	openedSessionId,
	recordingWriter,
	startHostCore,
	useOccupancyLifecycle,
} from "./helpers/rpc-occupancy-rig.ts";

/**
 * Occupancy contract for the shared multi-session RPC host:
 *
 * - (4.1) sessions idle beyond a configurable window are evicted through the
 *   normal close path (never one with an active turn), and a host whose
 *   registry stays empty exits instead of residenting forever;
 * - (4.2) the session cap is in `rpc-session-occupancy-cap.test.ts`.
 *
 * Time is driven exclusively by vitest fake timers plus the injected `now`
 * clocks, so nothing here depends on wall-clock sleeps.
 */

const IDLE_WINDOW_MS = 1_000;

describe("shared RPC host occupancy", () => {
	const { tempDir } = useOccupancyLifecycle();

	test("(4.1a) evicts sessions idle beyond the window through the normal close path", async () => {
		const dir = await tempDir();
		const { createRuntime, states } = createRuntimeFactory();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: IDLE_WINDOW_MS,
			emptyExitMs: Number.POSITIVE_INFINITY,
		});
		const sessionPath = join(dir, "idle.jsonl");
		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath });
		const sessionId = openedSessionId(rig.records);
		expect(rig.registry.list()).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 2);

		expect(rig.registry.list()).toHaveLength(0);
		expect(states[0]?.runtimeDisposals).toBe(1);
		expect(rig.bindingDisposals()).toBe(1);
		const closed = rig.records.find((record) => record.command === "close_session" && record.sessionId === sessionId);
		expect(closed).toMatchObject({ type: "response", success: true });
		// The path reservation is released, so a client can immediately resume.
		await rig.router.handle({ id: "reopen", type: "open_session", cwd: dir, sessionPath });
		expect(rig.registry.list()).toHaveLength(1);
		expect(openedSessionId(rig.records)).not.toBe(sessionId);
	});

	test("(4.1a) never evicts a session with an active turn and evicts one window after it settles", async () => {
		const dir = await tempDir();
		const { createRuntime, states } = createRuntimeFactory();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: IDLE_WINDOW_MS,
			emptyExitMs: Number.POSITIVE_INFINITY,
		});
		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "turn.jsonl") });
		expect(rig.registry.list()).toHaveLength(1);

		states[0]!.isStreaming = true;
		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 5);
		expect(rig.registry.list()).toHaveLength(1);
		expect(states[0]?.runtimeDisposals).toBe(0);

		states[0]!.isStreaming = false;
		// The idle clock restarts at settlement, not at the last command before the turn.
		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS / 2);
		expect(rig.registry.list()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 2);
		expect(rig.registry.list()).toHaveLength(0);
	});

	test.each([
		["a background terminal job", "hasBackgroundJob"],
		["a running bash command", "isBashRunning"],
		["compaction", "isCompacting"],
		["barrier-held session work", "hasSessionWork"],
	] as Array<[string, "hasBackgroundJob" | "isBashRunning" | "isCompacting" | "hasSessionWork"]>)(
		"(4.1a) defers eviction while %s outlives the turn",
		async (_label, source) => {
			const dir = await tempDir();
			const { createRuntime, states } = createRuntimeFactory();
			const rig = createRouterRig(dir, createRuntime, {
				idleEvictionMs: IDLE_WINDOW_MS,
				emptyExitMs: Number.POSITIVE_INFINITY,
			});
			await rig.router.handle({
				id: "open",
				type: "open_session",
				cwd: dir,
				sessionPath: join(dir, `${source}.jsonl`),
			});

			states[0]![source] = true;
			await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 4);
			expect(rig.registry.list()).toHaveLength(1);
			expect(states[0]?.runtimeDisposals).toBe(0);

			// Only once the work settles does the idle window start running again.
			states[0]![source] = false;
			await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS / 2);
			expect(rig.registry.list()).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 2);
			expect(rig.registry.list()).toHaveLength(0);
		},
	);

	test("(4.1a) routing a command refreshes the idle window", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: IDLE_WINDOW_MS,
			emptyExitMs: Number.POSITIVE_INFINITY,
		});
		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "touch.jsonl") });
		const sessionId = openedSessionId(rig.records);

		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 0.8);
		await rig.router.handle({ id: "prompt", type: "prompt", message: "still here", sessionId });
		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 0.8);
		expect(rig.registry.list()).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 0.6);
		expect(rig.registry.list()).toHaveLength(0);
	});

	test("(4.1a) evicting a shared session closes every attachment once and tolerates stale client closes", async () => {
		const dir = await tempDir();
		const { createRuntime, states } = createRuntimeFactory();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: IDLE_WINDOW_MS,
			emptyExitMs: Number.POSITIVE_INFINITY,
		});
		const sessionPath = join(dir, "shared.jsonl");
		await rig.router.handle({ id: "first", type: "open_session", cwd: dir, sessionPath });
		await rig.router.handle({ id: "second", type: "open_session", cwd: dir, sessionPath });
		const sessionId = openedSessionId(rig.records);
		expect(rig.registry.list()).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 2);

		expect(rig.registry.list()).toHaveLength(0);
		expect(states[0]?.runtimeDisposals).toBe(1);
		expect(rig.bindingDisposals()).toBe(1);
		expect(rig.uiRequestsCancelled()).toBeGreaterThanOrEqual(1);
		const staleClose = await rig.router.handle({ id: "late", type: "close_session", sessionId });
		expect(staleClose).toMatchObject({ success: false, error: "unknown_session" });
	});

	test("(4.1b) signals host exit once the registry stays empty, resetting on live sessions", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const onEmptyExit = vi.fn();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: Number.POSITIVE_INFINITY,
			emptyExitMs: 5_000,
			onEmptyExit,
		});

		await vi.advanceTimersByTimeAsync(4_000);
		expect(onEmptyExit).not.toHaveBeenCalled();

		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "empty.jsonl") });
		const sessionId = openedSessionId(rig.records);
		await vi.advanceTimersByTimeAsync(2_000);
		await rig.router.handle({ id: "close", type: "close_session", sessionId });

		await vi.advanceTimersByTimeAsync(3_000);
		expect(onEmptyExit).not.toHaveBeenCalled();
		// Exit lands at the first tick at or beyond 5s of continuous emptiness.
		await vi.advanceTimersByTimeAsync(4_000);
		expect(onEmptyExit).toHaveBeenCalledTimes(1);
		// The sweep stops after exit: exactly once, ever.
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onEmptyExit).toHaveBeenCalledTimes(1);
	});

	test("(B2) never exits while a client is connected but sessionless, and exits once it disconnects", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const onEmptyExit = vi.fn();
		let connectedClients = 1;
		createRouterRig(dir, createRuntime, {
			idleEvictionMs: Number.POSITIVE_INFINITY,
			emptyExitMs: 2_000,
			onEmptyExit,
			canExitWhenEmpty: () => connectedClients === 0,
		});

		// A connected client with zero sessions is occupancy: exiting here would drop
		// its socket and read as a crash to the supervisor.
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onEmptyExit).not.toHaveBeenCalled();

		connectedClients = 0;
		// The window starts at disconnect, not before it.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(onEmptyExit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(3_000);
		expect(onEmptyExit).toHaveBeenCalledTimes(1);
	});

	test("(follow-up) eviction leaves no sealed-handle residue for the evicted epoch", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: IDLE_WINDOW_MS,
			emptyExitMs: Number.POSITIVE_INFINITY,
		});
		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "sealed.jsonl") });
		const sessionId = openedSessionId(rig.records);

		await vi.advanceTimersByTimeAsync(IDLE_WINDOW_MS * 2);
		expect(rig.registry.list()).toHaveLength(0);

		// Sealing keeps a torn-down session's records from trailing its close
		// response; it must not outlive the runtime it protected.
		expect(rig.writer.enqueue(sessionId, { type: "message_update" })).toBe(true);
	});

	test("(4.1b) router dispose stops the occupancy sweep", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const onEmptyExit = vi.fn();
		const rig = createRouterRig(dir, createRuntime, {
			idleEvictionMs: Number.POSITIVE_INFINITY,
			emptyExitMs: 1_000,
			onEmptyExit,
		});
		await rig.router.handle({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "gone.jsonl") });
		await rig.dispose();

		await vi.advanceTimersByTimeAsync(5_000);
		expect(onEmptyExit).not.toHaveBeenCalled();
	});

	test("(4.1b) host core arms the empty-host exit from explicit overrides", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const { writer, records } = recordingWriter();
		const onEmptyExit = vi.fn();
		const { handle } = startHostCore(
			{ agentDir: dir, createRuntime, cwd: dir, createBinding: fakeBindingFactory() },
			writer,
			[],
			{
				idleEvictionMs: Number.POSITIVE_INFINITY,
				emptyExitMs: 2_000,
				onEmptyExit,
			},
		);
		const line = (command: Record<string, unknown>): string => JSON.stringify(command);

		await handle(line({ id: "open", type: "open_session", cwd: dir, sessionPath: join(dir, "core.jsonl") }));
		await handle(line({ id: "close", type: "close_session", sessionId: openedSessionId(records) }));

		await vi.advanceTimersByTimeAsync(3_000);
		expect(onEmptyExit).toHaveBeenCalledTimes(1);
	});
});
