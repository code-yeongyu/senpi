import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { cjkExtraChars } from "../../../src/core/compaction/overflow-retry.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { buildRpcSessionState } from "../../../src/modes/rpc/rpc-session-state.ts";
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createTestResourceLoader } from "../../utilities.ts";

describe("RPC get_state and compaction_start logging avoid synchronous blob rehydration", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("does not rehydrate spilled resident blobs when buildRpcSessionState() runs after idle settle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-get-state-norehyd-"));
		dirs.push(dir);
		const primary = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, dir);
		const settingsManager = SettingsManager.create(dir, dir);
		const sessionManager = SessionManager.create(dir, dir);

		const bigText = "X".repeat(256 * 1024);
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "hi" }],
			timestamp: Date.now() - 200,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc_1",
			toolName: "read",
			content: [{ type: "text", text: bigText }],
			isError: false,
			timestamp: Date.now() - 100,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: primary.api,
			provider: primary.provider,
			model: primary.id,
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});

		const agent = new Agent({
			streamFn: (() => createAssistantMessageEventStream()) as StreamFn,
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
		session.agent.state.messages = (await sessionManager.buildSessionContext()).messages;
		session.releaseSettledSessionMemory({ aggressive: true });
		await sessionManager.getResidentStore().whenSpillsSettled();

		const statsBefore = sessionManager.getResidentStoreStats();
		expect(statsBefore.blobCount).toBe(0);
		expect(statsBefore.evictedCount).toBeGreaterThan(0);

		const state = buildRpcSessionState(session);
		expect(state.messageCount).toBe(3);

		// buildRpcSessionState must NOT have called session.messages -> _runtimeMessages() -> materializeString()!
		const statsAfter = sessionManager.getResidentStoreStats();
		expect(statsAfter.blobCount).toBe(0);
		expect((session as unknown as { _runtimeMessagesTokenized: boolean })._runtimeMessagesTokenized).toBe(true);
		session.dispose();
	});

	it("computes cjkExtraChars iteratively across BMP CJK, Hangul, fullwidth, and supplementary ideographs without regex stack overflow", () => {
		expect(cjkExtraChars("hello world 123")).toBe(0);
		expect(cjkExtraChars("안녕하세요")).toBe(5 * 2);
		expect(cjkExtraChars("漢字テスト")).toBe(5 * 2);
		// Supplementary CJK Extension B character U+20000 (surrogate pair = 2 UTF-16 code units, matching /.../gu match[0].length!)
		expect(cjkExtraChars("\u{20000}")).toBe(2 * 2);
		// 10 MB pure ASCII base64 string must finish without RangeError
		expect(cjkExtraChars("A".repeat(10 * 1024 * 1024))).toBe(0);
	});
});
