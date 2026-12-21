import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createTestResourceLoader } from "../../utilities.ts";

// senpi#3931: failure compaction_end must be emitted AFTER isCompacting clears, and RPC set_model
// arriving during compaction must defer instead of refusing with "busy" and apply once compaction ends.

async function createCompactionSession(dir: string, gateSummary: { release?: () => void }) {
	const primary = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
	const target = catalogModel("openai", "openai-responses", (m) => m.contextWindow >= 200_000);
	const authStorage = AuthStorage.create(join(dir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key-a" }));
	await authStorage.modify("openai", async () => ({ type: "api_key", key: "test-key-o" }));
	const modelRegistry = await createModelRegistry(authStorage, dir);
	const settingsManager = SettingsManager.create(dir, dir);
	settingsManager.applyOverrides({
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 16384 },
		retry: { enabled: false },
	});
	const sessionManager = SessionManager.create(dir, dir);

	const streamFn: StreamFn = (m) => {
		const stream = createAssistantMessageEventStream();
		const emitError = () => {
			stream.push({
				type: "error",
				reason: "error",
				error: {
					...fauxAssistantMessage(""),
					api: m.api,
					provider: m.provider,
					model: m.id,
					stopReason: "error",
					errorMessage: "503 upstream_unavailable",
				},
			});
		};
		if (gateSummary.release === undefined) {
			gateSummary.release = emitError;
		} else {
			queueMicrotask(emitError);
		}
		return stream;
	};

	const agent = new Agent({
		streamFn,
		initialState: { model: primary, systemPrompt: "System", tools: [] },
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: dir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader: createTestResourceLoader(),
	});

	const now = Date.now();
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Earlier turn to compact" }],
		timestamp: now - 2000,
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Earlier reply" }],
		api: primary.api,
		provider: primary.provider,
		model: primary.id,
		usage: {
			input: 189_000,
			output: 1_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 190_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: now - 1000,
	});
	session.agent.state.messages = (await sessionManager.buildSessionContext()).messages;
	return { session, primary, target };
}

describe("senpi#3931 compaction_end clears isCompacting before emission and RPC set_model defers cleanly", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("clears isCompacting before emitting failure compaction_end in manual compact()", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-3931-manual-"));
		dirs.push(dir);
		const gate: { release?: () => void } = {};
		const { session } = await createCompactionSession(dir, gate);

		let isCompactingDuringEnd: boolean | undefined;
		session.subscribe((event) => {
			if (event.type === "compaction_end") {
				isCompactingDuringEnd = session.isCompacting;
			}
		});

		const compactPromise = session.compact();
		// Wait until streamFn registered the release callback (deterministic event, no fixed sleep).
		await new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsub();
					resolve();
				}
			});
		});
		while (!gate.release) await new Promise((resolve) => setImmediate(resolve));
		gate.release();

		await expect(compactPromise).rejects.toThrow(/503 upstream_unavailable/i);
		expect(isCompactingDuringEnd).toBe(false);
		expect(session.isCompacting).toBe(false);
		session.dispose();
	});

	it("defers RPC set_model during active pre-prompt compaction instead of refusing busy and applies it when compaction ends", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-3931-rpc-"));
		dirs.push(dir);
		const gate: { release?: () => void } = {};
		const { session, target } = await createCompactionSession(dir, gate);

		const outputs: Array<Record<string, unknown>> = [];
		const rpc = createRpcConnectionHandler(
			{
				session,
				newSession: async () => ({ cancelled: false }),
				switchSession: async () => ({ cancelled: false }),
				fork: async () => ({ cancelled: false }),
				importFromJsonl: async () => ({ cancelled: false }),
				reload: async () => {},
				runInProjectTrustChangeOrder: async <T>(fn: () => Promise<T>) => fn(),
				setRebindSession: () => {},
				rebindSession: async () => {},
				dispose: async () => {},
			} as never,
			{
				writeRaw: (chunk: string) => {
					for (const line of chunk.split("\n")) {
						if (line.trim()) outputs.push(JSON.parse(line) as Record<string, unknown>);
					}
				},
				waitForBackpressure: async () => {},
			},
		);

		const compactionStarted = new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsub();
					resolve();
				}
			});
		});
		const modelChanged = new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "model_changed") {
					unsub();
					resolve();
				}
			});
		});

		const promptPromise = session.prompt("Next turn").catch(() => {});
		await compactionStarted;
		while (!gate.release) await new Promise((resolve) => setImmediate(resolve));
		expect(session.isCompacting).toBe(true);
		expect(session.isStreaming).toBe(false);

		await rpc.handleInputLine(
			JSON.stringify({
				id: "req_set_model",
				type: "set_model",
				provider: target.provider,
				modelId: target.id,
				scope: "session",
				effectId: "eff_3931_test",
				settingsRevision: "rev_1",
				expectedDurableSessionId: session.sessionId,
			}),
		);

		const setModelResp = outputs.find((o) => o.type === "response" && o.id === "req_set_model") as
			| { data?: { state?: string; effect?: { outcome?: { reason?: string } } } }
			| undefined;
		expect(setModelResp?.data?.state).toBe("accepted");

		// Release the failing 503 compaction; once compaction settles, the deferred set_model must apply!
		gate.release();
		await promptPromise;
		await Promise.race([
			modelChanged,
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("deferred set_model did not apply after compaction_end")), 2000),
			),
		]);

		expect(session.model?.provider).toBe(target.provider);
		expect(session.model?.id).toBe(target.id);
		await rpc.dispose();
		session.dispose();
	});

	it("keeps RPC set_model deferred while a continuation holds _sessionWorkBarrier after compaction_end and applies once the continuation releases it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-3931-continuation-"));
		dirs.push(dir);
		const gate: { release?: () => void } = {};
		const { session, primary, target } = await createCompactionSession(dir, gate);

		const outputs: Array<Record<string, unknown>> = [];
		const rpc = createRpcConnectionHandler(
			{
				session,
				newSession: async () => ({ cancelled: false }),
				switchSession: async () => ({ cancelled: false }),
				fork: async () => ({ cancelled: false }),
				importFromJsonl: async () => ({ cancelled: false }),
				reload: async () => {},
				runInProjectTrustChangeOrder: async <T>(fn: () => Promise<T>) => fn(),
				setRebindSession: () => {},
				rebindSession: async () => {},
				dispose: async () => {},
			} as never,
			{
				writeRaw: (chunk: string) => {
					for (const line of chunk.split("\n")) {
						if (line.trim()) outputs.push(JSON.parse(line) as Record<string, unknown>);
					}
				},
				waitForBackpressure: async () => {},
			},
		);

		const compactionStarted = new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsub();
					resolve();
				}
			});
		});
		const compactionEnded = new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "compaction_end") {
					unsub();
					resolve();
				}
			});
		});
		const modelChanged = new Promise<void>((resolve) => {
			const unsub = session.subscribe((event) => {
				if (event.type === "model_changed") {
					unsub();
					resolve();
				}
			});
		});

		const promptPromise = session.prompt("Next turn").catch(() => {});
		await compactionStarted;
		while (!gate.release) await new Promise((resolve) => setImmediate(resolve));

		// Simulate a scheduled continuation holding _sessionWorkBarrier across and after compaction_end.
		const barrier = (session as unknown as { _sessionWorkBarrier: { begin: () => () => void } })._sessionWorkBarrier;
		const releaseContinuation = barrier.begin();

		await rpc.handleInputLine(
			JSON.stringify({
				id: "req_set_model_cont",
				type: "set_model",
				provider: target.provider,
				modelId: target.id,
				scope: "session",
				effectId: "eff_3931_cont",
				settingsRevision: "rev_cont",
				expectedDurableSessionId: session.sessionId,
			}),
		);
		const resp = outputs.find((o) => o.type === "response" && o.id === "req_set_model_cont") as
			| { data?: { state?: string } }
			| undefined;
		expect(resp?.data?.state).toBe("accepted");

		// End compaction while the continuation still holds _sessionWorkBarrier.
		gate.release();
		await compactionEnded;
		await promptPromise;
		// Flush microtasks/immediates: while the continuation holds the barrier, the model stays on primary.
		await new Promise((resolve) => setImmediate(resolve));
		expect(session.isCompacting).toBe(false);
		expect(session.activitySnapshot.hasSessionWork).toBe(true);
		expect(session.model?.id).toBe(primary.id);

		// Once the continuation releases its barrier, the deferred set_model applies automatically.
		releaseContinuation();
		await Promise.race([
			modelChanged,
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new Error("deferred set_model did not apply after continuation released barrier")),
					2000,
				),
			),
		]);
		expect(session.model?.provider).toBe(target.provider);
		expect(session.model?.id).toBe(target.id);

		await rpc.dispose();
		session.dispose();
	});
});
