import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { estimateTokensWithMetrics } from "../../../src/core/compaction/compaction.ts";
import { filterContextExcludedMessages } from "../../../src/core/messages.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { RESIDENT_STRING_PREFIX, ResidentStringStore } from "../../../src/core/session-resident-store.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createTestResourceLoader } from "../../utilities.ts";

function readSessionLog(cwd: string): Array<Record<string, unknown>> {
	const logPath = join(cwd, "agent", "logs", "session.log");
	return readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function countDiskBlobFiles(dir: string): number {
	let count = 0;
	const walk = (d: string) => {
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			const full = join(d, ent.name);
			if (ent.isDirectory()) walk(full);
			else if (ent.name.endsWith(".blob")) count++;
		}
	};
	walk(dir);
	return count;
}

describe("senpi#9337 persisted compaction log token estimate avoids spilled-blob rehydration", () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("logs persisted compaction tokens with zero materializeString calls and zero blob reads when spilled blobs exist on disk and in resident cache", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9337-persisted-log-"));
		dirs.push(dir);
		const primary = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, dir);
		const settingsManager = SettingsManager.create(dir, dir);
		const sessionManager = SessionManager.create(dir, dir);

		// Append two large tool results so one spills to disk (evictedCount > 0, disk blob files > 0)
		// while a second stays resident (blobCount > 0) under non-aggressive idle release!
		const hugeSpilled = "X".repeat(1200 * 1024);
		const mediumResident = "Y".repeat(128 * 1024);
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "hi" }],
			timestamp: Date.now() - 300,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc_1",
			toolName: "read",
			content: [{ type: "text", text: hugeSpilled }],
			isError: false,
			timestamp: Date.now() - 200,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc_2",
			toolName: "read",
			content: [{ type: "text", text: mediumResident }],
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
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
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
			agentDir: join(dir, "agent"),
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
		session.agent.state.messages = (await sessionManager.buildSessionContext()).messages;
		// Non-aggressive release spills the 1.2 MiB blob to disk (evictedCount > 0, disk blobs > 0)
		// while retaining the 128 KiB blob in the resident store (blobCount > 0).
		session.releaseSettledSessionMemory();
		await sessionManager.getResidentStore().whenSpillsSettled();

		const store = sessionManager.getResidentStore();
		const statsBefore = sessionManager.getResidentStoreStats();
		expect(statsBefore.blobCount).toBeGreaterThan(0);
		expect(statsBefore.evictedCount ?? 0).toBeGreaterThan(0);
		expect(countDiskBlobFiles(dir)).toBeGreaterThan(0);

		const expectedTokens = filterContextExcludedMessages(session.agent.state.messages).reduce(
			(sum, message) => sum + estimateTokensWithMetrics(message, (text) => store.stringMetrics(text)),
			0,
		);
		expect(expectedTokens).toBeGreaterThan(300_000);

		const materializeString = vi.spyOn(
			ResidentStringStore.prototype as unknown as { materializeString: (...args: unknown[]) => unknown },
			"materializeString",
		);
		const readBlob = vi.spyOn(
			ResidentStringStore.prototype as unknown as { _readBlob: (id: string) => string | undefined },
			"_readBlob",
		);
		const materializeInPlace = vi.spyOn(ResidentStringStore.prototype, "materializeInPlace");

		const emit = Reflect.get(session, "_emit");
		expect(typeof emit).toBe("function");
		emit.call(session, { type: "compaction_start", reason: "threshold", requestId: "9337-start" });

		const start = readSessionLog(dir).findLast((line) => line.event === "compaction_start");
		expect(start).toMatchObject({ event: "compaction_start", reason: "threshold", mode: "auto" });
		expect(start?.tokensBefore).toBe(expectedTokens);
		expect(start?.tokensFallback).toBeUndefined();

		const estimate = Reflect.get(session, "_estimateCompactionLogTokens");
		expect(typeof estimate).toBe("function");
		expect(estimate.call(session, "persisted")).toBe(expectedTokens);

		expect({
			materializeString: materializeString.mock.calls.length,
			readBlob: readBlob.mock.calls.length,
			materializeInPlace: materializeInPlace.mock.calls.length,
			runtimeTokenized: (session as unknown as { _runtimeMessagesTokenized: boolean })._runtimeMessagesTokenized,
		}).toEqual({ materializeString: 0, readBlob: 0, materializeInPlace: 0, runtimeTokenized: true });

		const toolResult = session.agent.state.messages.find((message) => message.role === "toolResult");
		const textPart =
			toolResult && "content" in toolResult && Array.isArray(toolResult.content) ? toolResult.content[0] : undefined;
		expect(textPart && textPart.type === "text" ? textPart.text.startsWith(RESIDENT_STRING_PREFIX) : false).toBe(
			true,
		);
		session.dispose();
	});

	it("emits explicit tokensFallback='active' when a paged persisted entry is absent from runtime messages (PO 19:48 review)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9337-missing-fallback-"));
		dirs.push(dir);
		const primary = catalogModel("anthropic", "anthropic-messages", (m) => m.contextWindow === 200_000);
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, dir);
		const settingsManager = SettingsManager.create(dir, dir);

		// Write a large session to disk, then re-open it so entries are paged (PAGE_ID_MARK) on branch structure.
		const writer = SessionManager.create(dir, dir);
		writer.appendMessage({
			role: "user",
			content: [{ type: "text", text: "prompt" }],
			timestamp: Date.now() - 200,
		});
		writer.appendMessage({
			role: "toolResult",
			toolCallId: "tc_paged",
			toolName: "read",
			content: [{ type: "text", text: "P".repeat(256 * 1024) }],
			isError: false,
			timestamp: Date.now() - 100,
		});
		writer.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: primary.api,
			provider: primary.provider,
			model: primary.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const sessionFile = writer.getSessionFile();
		if (!sessionFile) throw new Error("expected sessionFile");

		const reopened = SessionManager.open(sessionFile, dir);
		expect(reopened.getResidentStoreStats().pagedCount ?? 0).toBeGreaterThan(0);
		const agent = new Agent({
			streamFn: (() => createAssistantMessageEventStream()) as StreamFn,
			initialState: { model: primary, systemPrompt: "System", tools: [] },
		});
		const session = new AgentSession({
			agent,
			sessionManager: reopened,
			settingsManager,
			cwd: dir,
			agentDir: join(dir, "agent"),
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
		// Populate runtime with ONLY the user message so the paged persisted toolResult is missing from runtime!
		const ctx = await reopened.buildSessionContext();
		session.agent.state.messages = ctx.messages.filter((m) => m.role === "user");

		const store = reopened.getResidentStore();
		const expectedActiveTokens = filterContextExcludedMessages(session.agent.state.messages).reduce(
			(sum, message) => sum + estimateTokensWithMetrics(message, (text) => store.stringMetrics(text)),
			0,
		);

		const materializeString = vi.spyOn(
			ResidentStringStore.prototype as unknown as { materializeString: (...args: unknown[]) => unknown },
			"materializeString",
		);
		const readBlob = vi.spyOn(
			ResidentStringStore.prototype as unknown as { _readBlob: (id: string) => string | undefined },
			"_readBlob",
		);

		const emit = Reflect.get(session, "_emit");
		emit.call(session, { type: "compaction_start", reason: "threshold", requestId: "9337-missing" });

		const start = readSessionLog(dir).findLast((line) => line.event === "compaction_start");
		expect(start).toMatchObject({
			event: "compaction_start",
			reason: "threshold",
			tokensBefore: expectedActiveTokens,
			tokensFallback: "active",
		});
		expect(materializeString).not.toHaveBeenCalled();
		expect(readBlob).not.toHaveBeenCalled();
		session.dispose();
	});
});
