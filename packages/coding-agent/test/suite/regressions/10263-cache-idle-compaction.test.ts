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

async function setup(
	cacheMiss = false,
	options?: { tokens?: number; contextWindow?: number; cacheRetention?: "none" | "short" | "long" },
) {
	const offer = deferred();
	const notify = vi.fn((text: string) => {
		if (text === OFFER) offer.resolve();
	});
	const tokens = options?.tokens ?? (cacheMiss ? 75_000 : 120_000);
	const usage = {
		...fauxAssistantMessage("").usage,
		cacheRead: tokens,
		totalTokens: tokens,
	};
	const warm = vi.fn(async () => ({
		supported: true as const,
		// As the Anthropic adapter answers: tokens without a price.
		usage: { input: 0, output: 0, cacheRead: cacheMiss ? 0 : tokens, cacheWrite: cacheMiss ? tokens : 0 },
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
				contextWindow: options?.contextWindow ?? (cacheMiss ? 80_000 : 1_000_000),
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				...(options?.cacheRetention ? { cacheRetention: options.cacheRetention } : {}),
			},
		],
		settings: {
			compaction: { keepRecentTokens: 1_000 },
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
	h.agent.state.model = {
		...h.getModel(),
		baseUrl: "https://api.anthropic.com",
		...(options?.cacheRetention ? { cacheRetention: options.cacheRetention } : {}),
	};
	await h.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ notify }) });
	const runner = h.getExtensionRunner();
	const createContext = runner.createContext.bind(runner);
	vi.spyOn(runner, "createContext").mockImplementation((...args) => ({
		...createContext(...args),
		getPromptCacheSafeWaitSeconds: () => (options?.cacheRetention === "none" ? undefined : 300),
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
				result: expect.objectContaining({ details: expect.objectContaining({ idleCacheWarmups: 3 }) }),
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

	it("counts each ping and the summary once in the session's cost (#10293)", async () => {
		vi.useFakeTimers();
		const fixture = await setup();
		const { h, manager } = fixture;
		const before = { ...manager.getUsageTotals() };
		await warmAndOffer(fixture);

		// Three times 120,000 cached tokens at $0.20 per million.
		expect(manager.getUsageTotals().cost - before.cost).toBeCloseTo(3 * 0.024, 6);
		expect(manager.getUsageTotals().latestCacheHitRate).toBe(before.latestCacheHitRate);

		await vi.advanceTimersByTimeAsync(10_000);
		await vi.waitFor(() => expect(h.session.compactionState).toMatchObject({ status: "completed" }), {
			timeout: 1_000,
		});
		const rows = (await manager.getEntries()).flatMap((entry) => (entry.type === "usage" ? [entry] : []));
		expect(rows.map(({ kind }) => kind)).toEqual(["cache_warm", "cache_warm", "cache_warm", "compaction"]);
		const summary = rows[3]?.usage;
		if (!summary) throw new Error("the summary left no usage row");
		// The scripted model has no price for its replies, so its share shows in the tokens.
		expect(summary.output).toBeGreaterThan(0);
		const after = manager.getUsageTotals();
		expect(after.output - before.output).toBe(summary.output);
		expect(after.cost - before.cost).toBeCloseTo(3 * 0.024 + summary.cost.total, 6);
		const stats = await h.session.getSessionStats();
		expect(stats.cost).toBeCloseTo(after.cost, 6);
		expect(stats.tokens.output).toBe(after.output);
	});

	it("restores legacy idle compaction after a cache miss below the warm-summary threshold", async () => {
		vi.useFakeTimers();
		const { h, warm } = await setup(true);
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
		expect(warm).toHaveBeenCalledOnce();
	});

	it("discards the prepared summary on the first draft edit", async () => {
		vi.useFakeTimers();
		const fixture = await setup();
		const { h, manager, notify } = fixture;
		await warmAndOffer(fixture);
		h.session.recordUserActivity("draft");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(notify.mock.calls).toEqual([
			[OFFER, "info"],
			["Kept as it is.", "info"],
		]);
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

	it("does not start legacy idle compaction when a new prompt arrives during its preflight await (r5120883509)", async () => {
		vi.useFakeTimers();
		// 80k / 150k = 53.3%: above idle-compaction warm floor, below before_agent_start proactive threshold.
		const { h, manager } = await setup(true, { tokens: 80_000, contextWindow: 150_000 });
		const runner = h.getExtensionRunner();
		// Pause the first branch read inside runLegacyIdle (replaceRewrittenWarmJob / startSpeculativeCompaction)
		// while a real user prompt arrives mid-await after fallback triggers offerLegacyIdle.
		const paused = deferred();
		const release = deferred();
		const origGetBranch = manager.getBranch.bind(manager);
		let intercepted = false;
		const spy = vi.spyOn(manager, "getBranch").mockImplementation(async (...args) => {
			if (!intercepted) {
				intercepted = true;
				const result = await origGetBranch(...args);
				spy.mockRestore();
				paused.resolve();
				await release.promise;
				return result;
			}
			return origGetBranch(...args);
		});
		h.session.recordUserActivity("prompt");
		await runner.emit({ type: "agent_end", messages: h.agent.state.messages });
		await runner.emit({ type: "agent_settled" });
		await vi.advanceTimersByTimeAsync(240_000);
		await paused.promise;
		// Real user prompt arrives while runLegacyIdle is suspended on its preflight await.
		// Track every model request: only the user prompt itself should hit the model, never a stale compaction summary.
		// A real new prompt arrives while runLegacyIdle is suspended on its preflight await.
		// Resolve the paused preflight await on `agent_start` while the new turn is active,
		// and verify no stale idle compaction starts before that turn finishes (`agent_end`).
		const STALE_SUMMARY = "STALE_LEGACY_COMPACTION_SUMMARY";
		let newPromptFinished = false;
		let staleIdleSummaryCalled = false;
		const responder = (request: { messages: unknown }) => {
			const text = JSON.stringify(request.messages);
			if (text.includes("Proactively compact at idle before the next agent turn")) {
				if (!newPromptFinished) staleIdleSummaryCalled = true;
				return fauxAssistantMessage(STALE_SUMMARY);
			}
			return fauxAssistantMessage("Answered new prompt");
		};
		h.setResponses([responder, responder, responder]);
		vi.useRealTimers();
		const unsubscribe = h.session.subscribe((ev) => {
			if (ev.type === "agent_start") {
				release.resolve();
			} else if (ev.type === "agent_end") {
				newPromptFinished = true;
				unsubscribe();
			}
		});
		await h.session.prompt("New prompt during legacy idle await");
		expect(staleIdleSummaryCalled).toBe(false);
		const history = JSON.stringify((await manager.buildSessionContext()).messages);
		expect(history).toContain("New prompt during legacy idle await");
		expect(history).not.toContain(STALE_SUMMARY);
	});

	it("falls back to legacy idle compaction on an Anthropic route without a cache TTL (r5119857207)", async () => {
		vi.useFakeTimers();
		const { h, warm, manager } = await setup(true, { cacheRetention: "none" });
		const runner = h.getExtensionRunner();
		h.session.recordUserActivity("prompt");
		await runner.emit({ type: "agent_end", messages: h.agent.state.messages });
		await runner.emit({ type: "agent_settled" });
		await vi.advanceTimersByTimeAsync(60_000);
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
		expect(warm).not.toHaveBeenCalled();
		const keepaliveEntries = (await manager.getEntries()).filter(
			(e) => e.type === "custom" && e.customType === "cache-keepalive",
		);
		expect(keepaliveEntries).toEqual([]);
	});

	it("skips paying for an idle pre-compaction summary when even a 0-token summary would be ineffective on a 1M window", async () => {
		vi.useFakeTimers();
		const manager = SessionManager.inMemory();
		// The shape of a real conversation: a few words, two very long messages with short answers, a short question. Scaled
		// to a 1M window, the kept tail reaches back to the first long message: a summary could only replace the few words.
		const long = "Entry 2600: the falcon juniper was moved to shelf 740. ".repeat(2_000);
		const turns: Array<[string, string, number]> = [
			["Hello", "Hello", 8_000],
			[long, "OK", 61_000],
			[long, "OK", 107_000],
			["Which shelf has entry 2600?", "740", 108_000],
		];
		for (const [question, answer, tokens] of turns) {
			manager.appendMessage({ role: "user", content: question, timestamp: Date.now() - 2_000 });
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: answer }],
				api: "anthropic-messages",
				provider: "idle-fixture",
				model: "idle-fixture",
				usage: {
					input: 0,
					output: 0,
					cacheRead: tokens,
					cacheWrite: 0,
					totalTokens: tokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now() - 1_000,
			});
		}

		const notify = vi.fn();
		const warm = vi.fn(async () => ({
			supported: true as const,
			usage: { input: 0, output: 0, cacheRead: 108_000, cacheWrite: 0 },
			usageRaw: {},
		}));
		const h = await createHarness({
			api: "anthropic-messages",
			provider: "idle-fixture",
			models: [
				{
					id: "idle-fixture",
					contextWindow: 1_000_000,
					cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				},
			],
			sessionManager: manager,
			restoreSessionContext: true,
			autoTitleSessions: false,
			extensionFactories: [compactionExtension, createCacheKeepAliveExtension()],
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
		let summaryCalls = 0;
		h.setResponses([
			() => {
				summaryCalls += 1;
				return fauxAssistantMessage(SUMMARY);
			},
		]);
		h.session.recordUserActivity("prompt");
		await runner.emit({ type: "agent_end", messages: h.agent.state.messages });
		await runner.emit({ type: "agent_settled" });
		await vi.advanceTimersByTimeAsync(3 * 240_000 + 20_000);
		expect(warm).toHaveBeenCalledTimes(3);
		expect(summaryCalls).toBe(0);
		expect(notify).not.toHaveBeenCalled();
		expect(h.eventsOfType("compaction_end")).toEqual([]);
	});
});
