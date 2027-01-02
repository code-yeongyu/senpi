import type { Model, WarmPromptCacheOptions, WarmPromptCacheResult } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCacheKeepAliveExtension } from "../../src/core/extensions/builtin/cache-keepalive/index.ts";
import {
	IDLE_PRECOMPACT_EVENT,
	IDLE_CACHE_STATE_EVENT,
	type IdlePrecompactRequest,
} from "../../src/core/extensions/builtin/cache-keepalive/policy.ts";
import type { ExtensionAPI, ExtensionContext } from "../../src/core/extensions/types.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-opus-5-6",
	name: "Claude Opus 5.6",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	contextWindow: 1_000_000,
	maxTokens: 8192,
};

type Handler = (event: any, ctx: ExtensionContext) => unknown;

function harness(
	options: {
		warm?: (options?: WarmPromptCacheOptions) => Promise<WarmPromptCacheResult>;
		maxConsecutive?: number;
		marginSeconds?: number;
		mode?: "tui" | "rpc";
		tokens?: number;
		settingsEnabled?: boolean;
		cacheWrite1h?: number;
		turnCacheReported?: boolean;
		goalArmed?: boolean;
		warmModel?: Model<"anthropic-messages">;
		sessionContext?: () => { messages: unknown[] };
	} = {},
) {
	const handlers = new Map<string, Handler[]>();
	const busHandlers = new Map<string, Array<(data: unknown) => void>>();
	const entries: Array<{ customType: string; data: any }> = [];
	const emitted: Array<{ channel: string; data: unknown }> = [];
	const notifications: string[] = [];
	let idle = true;
	let pending = false;
	let acceptedPersonRequest = false;
	const warm = vi.fn(
		options.warm ??
			(async (): Promise<WarmPromptCacheResult> => ({
				supported: true,
				usage: { input: 0, output: 0, cacheRead: options.tokens ?? 45_000, cacheWrite: 0 },
				usageRaw: {},
			})),
	);
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
		registerEntryRenderer: vi.fn(),
		getActiveTools: () => [],
		getAllTools: () => [],
		events: {
			emit: (channel: string, data: unknown) => {
				emitted.push({ channel, data });
				for (const handler of busHandlers.get(channel) ?? []) handler(data);
			},
			on: (channel: string, handler: (data: unknown) => void) => {
				busHandlers.set(channel, [...(busHandlers.get(channel) ?? []), handler]);
				return () => {};
			},
		},
	} as unknown as ExtensionAPI;
	createCacheKeepAliveExtension()(pi);
	const settings = SettingsManager.inMemory({
		promptCache: {
			keepAlive: {
				enabled: options.settingsEnabled,
				maxConsecutive: options.maxConsecutive,
				marginSeconds: options.marginSeconds,
			},
		},
	});
	const ctx = {
		mode: options.mode ?? "tui",
		model: options.warmModel ?? model,
		isIdle: () => idle,
		hasPendingMessages: () => pending,
		getMessageRevision: () => 7,
		getContextUsage: () => ({ tokens: options.tokens ?? 45_000, contextWindow: model.contextWindow }),
		getCompactionSettings: () => ({ enabled: true }),
		getPromptCacheSafeWaitSeconds: () => (options.warmModel?.cacheRetention === "long" ? 3600 : 300),
		getPromptCacheKeepAliveSettings: () => settings.getPromptCacheKeepAliveSettings(),
		getSystemPrompt: () => "system",
		takeIdlePromptCacheRequest: () => {
			if (!acceptedPersonRequest) return undefined;
			acceptedPersonRequest = false;
			return {
				warm: (signal: AbortSignal, timeoutMs: number) => warm({ signal, timeoutMs }),
				canExtend: () => true,
			};
		},
		prepareProviderRequest: async (messages: any[]) => ({
			messages,
			transformPayload: async (payload: unknown) => payload,
			transformHeaders: async (headers: any) => headers,
		}),
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key", headers: {} }),
		},
		sessionManager: {
			getSessionId: () => "session-1",
			buildSessionContext: options.sessionContext ?? (() => ({ messages: [] })),
		},
		ui: { notify: (message: string) => notifications.push(message) },
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
	async function fire(event: string, data: any = { type: event }) {
		for (const handler of handlers.get(event) ?? []) await handler(data, ctx);
	}
	if (options.goalArmed) pi.events?.emit("goal_continuation_timer_state", { armed: true, kind: "monitor" });
	async function endTurn(person = true) {
		if (person) await fire("input", { type: "input", source: "interactive", attribution: "user" });
		acceptedPersonRequest = person;
		const event = structuredClone(agentEnd);
		const assistant = event.messages[1];
		if (assistant?.role !== "assistant" || !assistant.usage) throw new Error("Missing assistant");
		assistant.timestamp = Date.now();
		assistant.usage.cacheRead = options.turnCacheReported === false ? 0 : (options.tokens ?? 45_000);
		if (options.cacheWrite1h !== undefined) {
			assistant.usage.cacheWrite = assistant.usage.cacheRead;
			Object.assign(assistant.usage, { cacheWrite1h: options.cacheWrite1h });
			assistant.usage.cacheRead = 0;
		}
		await fire("agent_end", event);
		await fire("agent_settled");
	}
	return {
		pi,
		endTurn,
		ctx,
		fire,
		warm,
		entries,
		emitted,
		notifications,
		setIdle: (v: boolean) => (idle = v),
		setPending: (v: boolean) => (pending = v),
	};
}

const agentEnd = {
	type: "agent_end",
	messages: [
		{ role: "user", content: "hello", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			timestamp: 2,
			usage: {
				input: 5_000,
				output: 10,
				cacheRead: 40_000,
				cacheWrite: 0,
				totalTokens: 45_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	],
};

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

describe("cache keep-alive", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("admits a 400k Opus prompt with the real default settings", async () => {
		const h = harness({ tokens: 400_000 });
		await h.endTurn();
		await advance(239_999);
		expect(h.warm).not.toHaveBeenCalled();
		await advance(1);
		expect(h.warm).toHaveBeenCalledOnce();
		expect(h.emitted).toContainEqual({
			channel: "cache_warm_ping",
			data: expect.objectContaining({ iteration: 1, cachedTokens: 400_000, ttlSeconds: 300 }),
		});
	});

	it("pings an Anthropic-compatible gateway whose model asserts cache support", async () => {
		const h = harness({
			warmModel: {
				...model,
				provider: "gateway",
				baseUrl: "https://gateway.example.test/anthropic",
				compat: { supportsLongCacheRetention: true },
			},
		});
		await h.endTurn();
		await advance(240_000);
		expect(h.warm).toHaveBeenCalledOnce();
	});

	it("does not ping an Anthropic-compatible gateway that opts out of cache support", async () => {
		const h = harness({
			warmModel: {
				...model,
				provider: "gateway",
				baseUrl: "https://gateway.example.test/anthropic",
				compat: { supportsLongCacheRetention: false },
			},
		});
		await h.endTurn();
		await advance(480_000);
		expect(h.warm).not.toHaveBeenCalled();
	});

	it.each([{ mode: "rpc" as const }, { settingsEnabled: false }])(
		"keeps unsupported or opted-out sessions silent (%j)",
		async (options) => {
			const h = harness(options);
			await h.endTurn();
			await advance(480_000);
			expect(h.warm).not.toHaveBeenCalled();
			expect(h.entries).toEqual([]);
		},
	);

	it.each([true, false])(
		"uses the last turn's cache report even on an unpriced route (%j)",
		async (turnCacheReported) => {
			const h = harness({ turnCacheReported, warmModel: { ...model, cost: { ...model.cost, unknown: true } } });
			await h.endTurn();
			await advance(240_000);
			expect(h.warm).toHaveBeenCalledTimes(turnCacheReported ? 1 : 0);
		},
	);

	it("stops without pinging when marginSeconds is at least the cache wait", async () => {
		const h = harness({ marginSeconds: 300 });
		await h.endTurn();
		await advance(480_000);
		expect(h.warm).not.toHaveBeenCalled();
		expect(h.entries.at(-1)?.data.stopReason).toBe("cache-expired");
	});

	it("does not reopen a warming stretch for an agent-driven completion", async () => {
		const h = harness();
		await h.endTurn(false);
		await advance(480_000);
		expect(h.warm).not.toHaveBeenCalled();
	});

	it("leaves detached work unarmed even when the session later reattaches", async () => {
		const h = harness();
		await h.fire("session_parked");
		await h.endTurn();
		await h.fire("session_resumed");
		await advance(480_000);
		expect(h.warm).not.toHaveBeenCalled();
	});

	it("does not warm when a Goal timer is already armed", async () => {
		const h = harness({ goalArmed: true });
		await h.endTurn();
		await advance(240_000);
		expect(h.warm).not.toHaveBeenCalled();
	});

	it("cancels when a Goal timer arms mid-wait", async () => {
		const h = harness();
		await h.endTurn();
		await advance(100_000);
		h.pi.events?.emit("goal_continuation_timer_state", { armed: true, kind: "monitor" });
		await advance(140_000);
		expect(h.warm).not.toHaveBeenCalled();
	});

	it("stops after three attempted pings and rejects a fourth arm", async () => {
		const h = harness();
		await h.endTurn();
		await advance(240_000 * 3);
		expect(h.warm).toHaveBeenCalledTimes(3);
		await advance(240_000);
		expect(h.warm).toHaveBeenCalledTimes(3);
		expect(h.entries.map((entry) => entry.data.phase)).toEqual(["started", "ping", "ping", "ping", "stopped"]);
		expect(h.entries.at(-1)?.data.stopReason).toBe("max-requests");
	});

	it("starts the count over on each human turn, including after 24 pings in the same session", async () => {
		const h = harness();
		for (let turn = 1; turn <= 9; turn++) {
			await h.endTurn();
			await advance(4 * 240_000);
			expect(h.warm).toHaveBeenCalledTimes(turn * 3);
			await h.endTurn(false);
			await advance(4 * 240_000);
			expect(h.warm).toHaveBeenCalledTimes(turn * 3);
		}
	});

	it("ignores legacy dollar settings", () => {
		const oldCaps = { maxCostUsdPerIdle: 0, maxCostUsdPerSession: 0 };
		const settings = SettingsManager.inMemory({ promptCache: { keepAlive: { enabled: true, ...oldCaps } } });
		expect(settings.getPromptCacheKeepAliveSettings()).toEqual({
			enabled: true,
			startupPrewarmEnabled: true,
			maxConsecutive: 3,
			marginSeconds: 60,
		});
	});

	it("aborts a pending timer on user input", async () => {
		const h = harness();
		await h.endTurn();
		await advance(100_000);
		await h.fire("input", { type: "input", text: "new work", source: "interactive" });
		await advance(200_000);
		expect(h.warm).not.toHaveBeenCalled();
		expect(h.entries.at(-1)?.data.stopReason).toBe("user-input");
	});

	it("stops silently on provider error", async () => {
		const h = harness({ warm: async () => Promise.reject(new Error("429 rate limited")) });
		await h.endTurn();
		await advance(240_000);
		expect(h.notifications).toEqual([]);
		expect(h.entries.at(-1)?.data).toMatchObject({ phase: "stopped", stopReason: "provider-error", iterations: 1 });
	});

	// senpi#10263: configured long retention alone does not admit an hour-long schedule.
	it.each([
		{ cacheWrite1h: 0, interval: 240_000 },
		{ cacheWrite1h: 45_000, interval: 3_540_000 },
	])("uses the provider's write split for the first deadline (%j)", async ({ cacheWrite1h, interval }) => {
		const h = harness({ warmModel: { ...model, cacheRetention: "long" }, cacheWrite1h });
		await h.endTurn();
		await advance(interval - 1);
		expect(h.warm).not.toHaveBeenCalled();
		await advance(1);
		expect(h.warm).toHaveBeenCalledOnce();
	});

	it("stands down after the first miss, including a partial rewrite", async () => {
		const h = harness({
			warm: async () => ({
				supported: true,
				usage: { input: 0, output: 0, cacheRead: 5_000, cacheWrite: 40_000 },
				usageRaw: {},
			}),
		});
		await h.endTurn();
		await advance(1_000_000);
		expect(h.warm).toHaveBeenCalledOnce();
		expect(h.entries.at(-1)?.data.stopReason).toBe("cache-miss");
	});

	it("passes an abort signal and resumes warming only after a new human turn", async () => {
		let signal: AbortSignal | undefined;
		const h = harness({
			warm: async (options) => {
				signal = options?.signal;
				return await new Promise<WarmPromptCacheResult>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
				});
			},
		});
		await h.endTurn();
		await advance(240_000);
		expect(signal?.aborted).toBe(false);
		await h.fire("session_stop");
		expect(signal?.aborted).toBe(true);
		await h.endTurn(false);
		await advance(240_000);
		expect(h.warm).toHaveBeenCalledOnce();
		await h.endTurn();
		await advance(240_000);
		expect(h.warm).toHaveBeenCalledTimes(2);
	});

	it.each([2, 4])("observes the configured limit of %d hits and offers just one summary", async (maxConsecutive) => {
		const h = harness({ tokens: 200_000, maxConsecutive });
		await h.endTurn();
		await advance(maxConsecutive * 240_000);
		const handoffs = h.emitted.filter(({ channel }) => channel === IDLE_PRECOMPACT_EVENT);
		expect(handoffs).toHaveLength(1);
		const request = handoffs[0]?.data as IdlePrecompactRequest;
		expect(request.warmupCount).toBe(maxConsecutive);
		request.onDone("attempted");
		request.onDone("skipped");
		await h.endTurn(false);
		await advance(1_000_000);
		expect(h.warm).toHaveBeenCalledTimes(maxConsecutive);
		expect(h.emitted.filter(({ channel }) => channel === IDLE_PRECOMPACT_EVENT)).toHaveLength(1);
		expect(h.emitted.filter(({ channel }) => channel === IDLE_CACHE_STATE_EVENT)).toEqual([
			{ channel: IDLE_CACHE_STATE_EVENT, data: { revision: 7, state: "warming" } },
		]);
	});

	it("offers the legacy fallback once when the speculative summary was skipped before dispatch", async () => {
		const h = harness({ tokens: 200_000 });
		await h.endTurn();
		await advance(720_000);
		const request = h.emitted.find(({ channel }) => channel === IDLE_PRECOMPACT_EVENT)?.data as IdlePrecompactRequest;
		request.onDone("skipped");
		request.onDone("skipped");
		await h.fire("agent_settled");
		await advance(1_000_000);
		expect(h.warm).toHaveBeenCalledTimes(3);
		expect(
			h.emitted.filter(
				({ channel, data }) =>
					channel === IDLE_CACHE_STATE_EVENT && (data as { state: string }).state === "fallback",
			),
		).toHaveLength(1);
	});

	it.each([99_999, 100_000])(
		"after exactly three hits at %d tokens, hands off to one idle compaction path",
		async (tokens) => {
			const h = harness({ tokens });
			await h.endTurn();
			await advance(720_000);
			expect(h.warm).toHaveBeenCalledTimes(3);
			const handoffs = h.emitted.filter(({ channel }) => channel === IDLE_PRECOMPACT_EVENT);
			const fallbacks = h.emitted.filter(
				({ channel, data }) =>
					channel === IDLE_CACHE_STATE_EVENT && (data as { state: string }).state === "fallback",
			);
			// Below the speculative-summary floor the legacy idle compaction takes over, exactly as after a miss.
			expect(handoffs).toHaveLength(tokens === 100_000 ? 1 : 0);
			expect(fallbacks).toHaveLength(tokens === 100_000 ? 0 : 1);
			if (tokens === 100_000) expect(handoffs[0]?.data).toMatchObject({ revision: 7, signal: { aborted: false } });
			else expect(h.entries.at(-1)?.data.stopReason).toBe("max-requests");
			await advance(720_000);
			expect(h.warm).toHaveBeenCalledTimes(3);
			await h.endTurn();
			await advance(240_000);
			expect(h.warm).toHaveBeenCalledTimes(4);
		},
	);
});
