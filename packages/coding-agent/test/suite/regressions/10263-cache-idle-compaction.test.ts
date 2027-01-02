import { fauxAssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCacheKeepAliveExtension } from "../../../src/core/extensions/builtin/cache-keepalive/index.ts";
import compactionExtension from "../../../src/core/extensions/builtin/compaction/index.ts";
import type { ExtensionContext } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";

const OFFER = "Compacting this conversation in 10 seconds. Type anything to keep it as it is.";
const SUMMARY = "The original conversation covered compaction and context retention.";
const originalUserText = (index: number) => `Original user message ${index}`;

function user(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

let harness: Harness | undefined;

afterEach(() => {
	harness?.cleanup();
	harness = undefined;
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function setup(fallback?: "cache-miss" | "cost-cap") {
	const offer = deferred();
	const notify = vi.fn((text: string) => {
		if (text === OFFER) offer.resolve();
	});
	const tokens = fallback ? 75_000 : 120_000;
	const usage = {
		...fauxAssistantMessage("").usage,
		cacheRead: tokens,
		totalTokens: tokens,
	};
	const warm = vi.fn(async () => ({
		supported: true as const,
		usage: fallback === "cache-miss" ? { ...usage, cacheRead: 0, cacheWrite: tokens } : usage,
		usageRaw: { cache_read_input_tokens: tokens },
	}));
	const manager = SessionManager.inMemory();
	for (let index = 0; index < 6; index++) {
		manager.appendMessage(user(originalUserText(index)));
		manager.appendMessage({
			...fauxAssistantMessage(`Message ${index}. ${"Here are the original details. ".repeat(1_400)}`),
			api: "anthropic-messages",
			provider: "idle-fixture",
			model: "idle-fixture",
			usage,
		});
	}
	let context: ExtensionContext | undefined;
	const h = await createHarness({
		provider: "idle-fixture",
		api: "anthropic-messages",
		models: [
			{
				id: "idle-fixture",
				contextWindow: fallback ? 80_000 : 1_000_000,
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			},
		],
		settings: {
			compaction: { keepRecentTokens: 1_000 },
			...(fallback === "cost-cap" ? { promptCache: { keepAlive: { maxCostUsdPerSession: 0.01 } } } : {}),
		},
		sessionManager: manager,
		restoreSessionContext: true,
		autoTitleSessions: false,
		extensionFactories: [
			compactionExtension,
			createCacheKeepAliveExtension(),
			(pi) => {
				pi.on("agent_settled", (_event, ctx) => {
					context = ctx;
				});
			},
		],
	});
	harness = h;
	h.agent.sessionId = h.sessionManager.getSessionId();
	h.agent.state.model = { ...h.getModel(), baseUrl: "https://api.anthropic.com" };
	await h.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ notify }) });
	const runner = h.getExtensionRunner();
	const createContext = runner.createContext.bind(runner);
	vi.spyOn(runner, "createContext").mockImplementation((...args) => ({
		...createContext(...args),
		getPromptCacheSafeWaitSeconds: () => 300,
		takeIdlePromptCacheRequest: () => ({ warm, canExtend: () => true }),
	}));
	h.setResponses([fauxAssistantMessage(SUMMARY)]);
	await runner.emit({ type: "agent_settled" });
	if (!context) throw new Error("Expected the bound TUI extension context");
	return { h, manager, notify, offer, warm, context };
}

async function warmAndOffer(fixture: Awaited<ReturnType<typeof setup>>) {
	const { h, offer, warm, notify } = fixture;
	const runner = h.getExtensionRunner();
	h.session.recordUserActivity("prompt");
	await runner.emit({ type: "agent_end", messages: h.agent.state.messages });
	await runner.emit({ type: "agent_settled" });
	await vi.advanceTimersByTimeAsync(3 * 240_000);
	await offer.promise;
	expect(warm).toHaveBeenCalledTimes(3);
	expect(notify.mock.calls).toEqual([[OFFER, "info"]]);
}

describe("TUI idle cache swap (#10263)", () => {
	it("publishes once after three hits, keeps /tree history and sends the compacted context on the next turn", async () => {
		vi.useFakeTimers();
		const fixture = await setup();
		const { h, manager, warm } = fixture;
		await warmAndOffer(fixture);
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.waitFor(
			() => {
				expect(h.session.compactionState).toMatchObject({ status: "completed" });
			},
			{ timeout: 1_000 },
		);
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(warm).toHaveBeenCalledTimes(3);
		expect(h.eventsOfType("compaction_end")).toEqual([
			expect.objectContaining({
				accepted: true,
				result: expect.objectContaining({ details: expect.objectContaining({ idleCacheSwap: true }) }),
			}),
		]);
		const original = (await manager.getEntries()).find(
			(entry) => entry.type === "message" && JSON.stringify(entry.message).includes(originalUserText(0)),
		);
		expect(original).toBeDefined();
		expect(JSON.stringify(await manager.getTree())).toContain(originalUserText(0));
		expect(JSON.stringify((await manager.buildSessionContext()).messages)).toContain(SUMMARY);
		vi.useRealTimers();
		let nextTurnMessages = "";
		h.setResponses([
			(request) => {
				nextTurnMessages = JSON.stringify(request.messages);
				return fauxAssistantMessage("Next turn response");
			},
		]);
		await h.session.prompt("Next turn after swap");
		expect(nextTurnMessages).toContain(SUMMARY);
		expect(nextTurnMessages.includes(originalUserText(2))).toBe(false);
		expect(nextTurnMessages).toContain("Next turn after swap");
	});

	it.each(["cache-miss", "cost-cap"] as const)("restores legacy idle compaction after %s", async (reason) => {
		vi.useFakeTimers();
		const { h, warm } = await setup(reason);
		const runner = h.getExtensionRunner();
		h.session.recordUserActivity("prompt");
		await runner.emit({ type: "agent_end", messages: h.agent.state.messages });
		await runner.emit({ type: "agent_settled" });
		await vi.advanceTimersByTimeAsync(240_000);
		await vi.waitFor(
			() =>
				expect(h.eventsOfType("compaction_end")).toEqual([
					expect.objectContaining({
						accepted: true,
						result: expect.objectContaining({ summary: SUMMARY }),
					}),
				]),
			{ timeout: 1_000 },
		);
		expect(warm).toHaveBeenCalledTimes(reason === "cache-miss" ? 1 : 0);
	});

	it("discards the prepared summary on the first draft edit", async () => {
		vi.useFakeTimers();
		const fixture = await setup();
		const { h, manager } = fixture;
		await warmAndOffer(fixture);
		h.session.recordUserActivity("draft");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.eventsOfType("compaction_end")).toEqual([]);
		expect((await manager.getEntries()).filter((entry) => entry.type === "compaction")).toHaveLength(0);
		expect(JSON.stringify((await manager.buildSessionContext()).messages)).toContain(originalUserText(0));
	});

	it("allows a real user turn while the final branch is read and rejects the stale swap", async () => {
		const { h, manager, context } = await setup();
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("Expected a seeded leaf");
		const started = deferred();
		const release = deferred();
		const getBranch = manager.getBranch.bind(manager);
		const branch = vi.spyOn(manager, "getBranch").mockImplementation(async (id, opts) => {
			if (opts?.forCompaction) {
				const source = await getBranch(id, opts);
				branch.mockRestore();
				started.resolve();
				await release.promise;
				return source;
			}
			return getBranch(id, opts);
		});
		const swap = context.applyCompaction(
			{
				summary: SUMMARY,
				firstKeptEntryId: leaf,
				tokensBefore: 120_000,
			},
			{
				reason: "extension",
				expectedRevision: context.getMessageRevision(),
				idleSwap: true,
				signal: new AbortController().signal,
			},
		);
		try {
			await Promise.race([
				started.promise,
				swap.then(() => {
					throw new Error("Swap ended before the pinned read");
				}),
			]);
			expect(h.session.isCompacting).toBe(false);
			h.setResponses([fauxAssistantMessage("I see the new message")]);
			await h.session.prompt("User message arrived during the swap");
		} finally {
			release.resolve();
		}
		expect(await swap).toMatchObject({ applied: false, reason: "stale" });
		expect(h.eventsOfType("compaction_end")).toEqual([]);
		const history = JSON.stringify((await manager.buildSessionContext()).messages);
		expect(history).toContain("User message arrived during the swap");
		expect(history).toContain(originalUserText(0));
		expect(history).not.toContain(SUMMARY);
	});
});
