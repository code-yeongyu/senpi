import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { estimateTokens, estimateTokensWithMetrics } from "../../../src/core/compaction/index.ts";
import { ResidentStringStore } from "../../../src/core/session-resident-store.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { RESIDENT_STRING_PREFIX } from "../../../src/core/session-resident-store.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createTestResourceLoader } from "../../utilities.ts";

// senpi#9309: releaseSettledSessionMemory() must release custom messages and spill all resident blobs,
// read-only getContextUsage() must not re-hydrate spilled blobs in place, and failed compaction must
// release materialized blobs when returning to idle.

async function createSeededSession(dir: string) {
	const model = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
	const authStorage = AuthStorage.create(join(dir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const modelRegistry = await createModelRegistry(authStorage, dir);
	const settingsManager = SettingsManager.create(dir, dir);
	settingsManager.applyOverrides({
		compaction: { enabled: true, keepRecentTokens: 1000, reserveTokens: 16384 },
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 },
	});
	const sessionManager = SessionManager.create(dir, dir);
	const streamFn: StreamFn = (m) => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({
				type: "error",
				reason: "error",
				error: {
					...fauxAssistantMessage(""),
					api: m.api,
					provider: m.provider,
					model: m.id,
					stopReason: "error",
					errorMessage: "503 upstream_unavailable (retry-after-ms: 10)",
				},
			});
		});
		return stream;
	};
	const agent = new Agent({
		streamFn,
		initialState: { model, systemPrompt: "System", tools: [] },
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
	const customBody = "CUSTOM_PAYLOAD_".padEnd(120_000, "c");
	const imageBody = "IMAGE_PAYLOAD_".padEnd(200_000, "i");
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Turn 1" }],
		timestamp: now - 3000,
	});
	sessionManager.appendCustomMessageEntry("senpi-codemode:notification", customBody, true);
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "tc_1",
		toolName: "screenshot",
		content: [
			{ type: "text", text: "Screenshot" },
			{ type: "image", mimeType: "image/png", data: imageBody },
		],
		isError: false,
		timestamp: now - 2000,
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Done" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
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
	return { session, sessionManager, customBody, imageBody };
}

function isTokenized(value: unknown): boolean {
	return typeof value === "string" && value.startsWith(RESIDENT_STRING_PREFIX);
}

describe("senpi#9309 idle memory release and zero-rehydration getContextUsage", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("releases custom messages copy-on-write and spills all resident store blobs on idle settle", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9309-idle-"));
		dirs.push(dir);
		const { session, sessionManager, customBody } = await createSeededSession(dir);
		// Capture the original custom message reference as a mounted TUI CustomMessageComponent would.
		const mountedCustomRef = session.agent.state.messages.find((m) => m.role === "custom");
		expect(mountedCustomRef).toBeDefined();

		session.releaseSettledSessionMemory({ aggressive: true });
		await sessionManager.getResidentStore().whenSpillsSettled();

		// The runtime message slot holds a resident token, while the mounted view's old reference stays intact.
		const runtimeCustom = session.agent.state.messages.find((m) => m.role === "custom");
		expect(runtimeCustom && "content" in runtimeCustom && isTokenized(runtimeCustom.content)).toBe(true);
		expect(mountedCustomRef && "content" in mountedCustomRef ? mountedCustomRef.content : undefined).toBe(customBody);

		// All resident strings in the store are spilled to disk blobs once idle settles.
		const stats = sessionManager.getResidentStoreStats();
		expect(stats.blobCount).toBe(0);
		expect(stats.blobBytes).toBe(0);

		// Public session.messages still hydrates the full custom body on demand.
		const hydratedCustom = session.messages.find((m) => m.role === "custom");
		expect(hydratedCustom && "content" in hydratedCustom ? hydratedCustom.content : undefined).toBe(customBody);
		session.dispose();
	});

	it("answers getContextUsage() without re-hydrating spilled blobs in place", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9309-usage-"));
		dirs.push(dir);
		const { session, sessionManager } = await createSeededSession(dir);

		session.releaseSettledSessionMemory({ aggressive: true });
		await sessionManager.getResidentStore().whenSpillsSettled();

		const usage = session.getContextUsage();
		expect(usage?.tokens).toBe(190_000);

		// Spilled image and custom strings in agent.state.messages must remain tokenized after getContextUsage().
		const toolResult = session.agent.state.messages.find((m) => m.role === "toolResult");
		const imgPart =
			toolResult && "content" in toolResult && Array.isArray(toolResult.content)
				? toolResult.content.find((p) => p.type === "image")
				: undefined;
		expect(imgPart && "data" in imgPart && isTokenized(imgPart.data)).toBe(true);

		const runtimeCustom = session.agent.state.messages.find((m) => m.role === "custom");
		expect(runtimeCustom && "content" in runtimeCustom && isTokenized(runtimeCustom.content)).toBe(true);
		session.dispose();
	});

	it("releases materialized blobs back to spilled state after a failed 503 pre-prompt compaction", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9309-503-"));
		dirs.push(dir);
		const { session, sessionManager } = await createSeededSession(dir);

		session.releaseSettledSessionMemory({ aggressive: true });
		await sessionManager.getResidentStore().whenSpillsSettled();

		await expect(session.prompt("Continue")).rejects.toThrow(/compaction/i);
		await sessionManager.getResidentStore().whenSpillsSettled();

		const toolResult = session.agent.state.messages.find((m) => m.role === "toolResult");
		const imgPart =
			toolResult && "content" in toolResult && Array.isArray(toolResult.content)
				? toolResult.content.find((p) => p.type === "image")
				: undefined;
		expect(imgPart && "data" in imgPart && isTokenized(imgPart.data)).toBe(true);
		// Normal idle settle caps resident blobs at 1 MiB (preserving small #2561 entries); aggressive pressure spills to 0.
		expect(sessionManager.getResidentStoreStats().blobBytes).toBeLessThanOrEqual(1024 * 1024);
		session.releaseSettledSessionMemory({ aggressive: true });
		await sessionManager.getResidentStore().whenSpillsSettled();
		expect(sessionManager.getResidentStoreStats().blobCount).toBe(0);
		session.dispose();
	});

	it("estimates identical tokens for spilled and rehydrated messages across every message role", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9309-equiv-"));
		dirs.push(dir);
		const store = new ResidentStringStore({ blobsDir: () => join(dir, "blobs") });
		const prose = "The quick brown fox jumps over the lazy dog. ".repeat(1_000);
		const base64Run = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".repeat(800);
		const mixed = `header: ${prose}\nblob=${base64Run}\nfooter`;
		const now = Date.now();
		const zeroUsage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		const messages: AgentMessage[] = [
			{ role: "user", content: mixed, timestamp: now },
			{
				role: "user",
				content: [
					{ type: "text", text: mixed },
					{ type: "image", mimeType: "image/png", data: base64Run },
				],
				timestamp: now,
			},
			{
				role: "assistant",
				content: [
					{ type: "text", text: prose },
					{ type: "thinking", thinking: mixed },
					{ type: "toolCall", id: "tc1", name: "write", arguments: { content: mixed, nested: [base64Run] } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude",
				usage: zeroUsage,
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [
					{ type: "text", text: mixed },
					{ type: "image", mimeType: "image/png", data: base64Run },
				],
				isError: false,
				timestamp: now,
			},
			{ role: "custom", customType: "senpi-codemode:notification", content: mixed, display: true, timestamp: now },
			{
				role: "bashExecution",
				command: prose,
				output: mixed,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: now,
			},
			{ role: "compactionSummary", summary: prose, tokensBefore: 1000, timestamp: now },
			{ role: "branchSummary", summary: mixed, fromId: "e1", timestamp: now },
			{ role: "configurationUpdate", content: prose, timestamp: now } as unknown as AgentMessage,
		];

		const resolver = (text: string) => store.stringMetrics(text);
		for (const original of messages) {
			const tokenIds = new Set<string>();
			const spilled = store.externalizeCopy(original, 1024, tokenIds);
			await store.spillResidentAsync(tokenIds);
			expect(store.stats().blobCount).toBe(0);
			const rehydrated = store.materialize(spilled);
			expect(estimateTokensWithMetrics(spilled, resolver), original.role).toBe(estimateTokens(rehydrated));
		}
		store.clear();
	});
});
