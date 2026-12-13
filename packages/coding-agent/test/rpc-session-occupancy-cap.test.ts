import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { type RpcSessionLaunchProfile, RpcSessionRegistry } from "../src/modes/rpc/session-registry.ts";
import {
	createRuntimeFactory,
	fakeBindingFactory,
	onTeardown,
	recordingWriter,
	startHostCore,
	useOccupancyLifecycle,
} from "./helpers/rpc-occupancy-rig.ts";

/**
 * Session cap for the shared multi-session RPC host (4.2): concurrent open_session is capped ONLY when a cap is
 * configured explicitly; the default admits logical sessions without bound.
 */

const profile = (cwd: string, sessionPath: string): RpcSessionLaunchProfile => ({
	cwd,
	sessionPath,
	permissionPreset: "default",
	creationModel: { provider: "test", modelId: "model" },
	initialThinkingLevel: "high",
});

describe("shared RPC host session cap", () => {
	const { tempDir } = useOccupancyLifecycle();

	test("(4.2) admits logical sessions without bound under the default policy", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		// No maxSessions and no SENPI_RPC_MAX_SESSIONS: the production default.
		const registry = new RpcSessionRegistry({ agentDir: dir, createRuntime });
		onTeardown(async () => {
			for (const { sessionId } of registry.list()) await registry.close(sessionId);
		});
		const opens = 12;

		const sessions = [];
		for (let index = 0; index < opens; index += 1) {
			sessions.push(await registry.openSession(profile(dir, join(dir, `unbounded-${index}.jsonl`))));
		}

		// Every open is a distinct logical session, well past the former cap of 8.
		expect(new Set(sessions.map((session) => session.sessionId)).size).toBe(opens);
		expect(sessions.every((session) => session.attached === undefined)).toBe(true);
		expect(registry.list()).toHaveLength(opens);
		expect(registry.list().every((entry) => entry.status === "open")).toBe(true);

		// Lifecycle still works at that occupancy: a close releases exactly its own
		// session and leaves every sibling open.
		const closed = sessions[0];
		if (closed === undefined) throw new Error("the first open returned no session");
		await registry.close(closed.sessionId);
		expect(registry.list()).toHaveLength(opens - 1);
		expect(registry.list().some((entry) => entry.sessionId === closed.sessionId)).toBe(false);
		// The released path reopens, and attach-on-open still joins a live session.
		// A fresh open OMITS `attached` entirely (it is only set to true on an attach),
		// so assert on the resolved value rather than matching a present-but-undefined key.
		const reopened = await registry.openSession(profile(dir, join(dir, "unbounded-0.jsonl")));
		expect(reopened.attached).toBeUndefined();
		await expect(registry.openSession(profile(dir, join(dir, "unbounded-1.jsonl")))).resolves.toMatchObject({
			attached: true,
		});
	});

	test("(4.2) the host core default policy leaves open_session uncapped", async () => {
		const dir = await tempDir();
		const { createRuntime } = createRuntimeFactory();
		const { writer, records } = recordingWriter();
		// Only the windows are overridden, so the session cap resolves the way a real
		// host resolves it with SENPI_RPC_MAX_SESSIONS unset.
		const { handle } = startHostCore(
			{ agentDir: dir, createRuntime, cwd: dir, createBinding: fakeBindingFactory() },
			writer,
			[],
			{ idleEvictionMs: Number.POSITIVE_INFINITY, emptyExitMs: Number.POSITIVE_INFINITY },
		);

		for (let index = 0; index < 9; index += 1) {
			await handle(
				JSON.stringify({
					id: `open-${index}`,
					type: "open_session",
					cwd: dir,
					sessionPath: join(dir, `host-unbounded-${index}.jsonl`),
				}),
			);
		}

		const opened = records.filter((record) => record.command === "open_session" && record.success !== false);
		expect(opened).toHaveLength(9);
		// Nine DISTINCT routing handles: a cap would have failed the 9th, and a routing
		// bug that reused one handle must not read as nine successful opens.
		expect(new Set(opened.map((record) => record.sessionId)).size).toBe(9);
		expect(records.filter((record) => record.command === "open_session" && record.success === false)).toEqual([]);
	});
});
