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
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createTestResourceLoader } from "../../utilities.ts";

// senpi#9308: pre-prompt and auto compaction must fall back along the configured modelFallback chain
// when the primary model fails with retryable 503 upstream_unavailable errors instead of wedging on RequiredCompactionError.

describe("senpi#9308 compaction 503 fallback routing", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("falls back to a healthy configured fallback model when pre-prompt compaction hits 503", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9308-503-"));
		dirs.push(dir);
		const primary = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
		const fallback = catalogModel("openai", "openai-responses", (m) => m.contextWindow >= 200_000);

		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key-a" }));
		await authStorage.modify("openai", async () => ({ type: "api_key", key: "test-key-o" }));
		const modelRegistry = await createModelRegistry(authStorage, dir);
		const settingsManager = SettingsManager.create(dir, dir);
		settingsManager.applyOverrides({
			compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 16384 },
			retry: {
				enabled: true,
				maxRetries: 1,
				baseDelayMs: 5,
				fallbackChains: {
					[`${primary.provider}/${primary.id}`]: [`${fallback.provider}/${fallback.id}`],
				},
			},
		});

		const sessionManager = SessionManager.create(dir, dir);
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const streamFn: StreamFn = (m) => {
			const stream = createAssistantMessageEventStream();
			const isPrimary = m.provider === primary.provider && m.id === primary.id;
			if (isPrimary) primaryCalls++;
			else fallbackCalls++;
			queueMicrotask(() => {
				if (isPrimary) {
					stream.push({
						type: "error",
						reason: "error",
						error: {
							...fauxAssistantMessage(""),
							api: m.api,
							provider: m.provider,
							model: m.id,
							stopReason: "error",
							errorMessage: "503 upstream_unavailable (retry-after-ms: 5)",
						},
					});
					return;
				}
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						...fauxAssistantMessage("Compacted and answered via fallback"),
						api: m.api,
						provider: m.provider,
						model: m.id,
						usage: {
							input: 500,
							output: 100,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 600,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				});
			});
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
			content: [{ type: "text", text: "Earlier task context" }],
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

		// Pre-prompt compaction hits 503 on primary, falls back to healthy fallback, compacts cleanly, and runs turn!
		await expect(session.prompt("Continue work")).resolves.toBeUndefined();
		expect(primaryCalls).toBeGreaterThan(0);
		expect(fallbackCalls).toBeGreaterThan(0);
		const entries = await sessionManager.getEntries();
		expect(entries.some((e) => e.type === "compaction")).toBe(true);
		session.dispose();
	});
});
