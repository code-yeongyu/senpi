import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model, WarmPromptCacheResult } from "@earendil-works/pi-ai";
import { createCacheKeepAliveExtension } from "../../src/core/extensions/builtin/cache-keepalive/index.ts";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import { writeGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import type { Goal } from "../../src/core/extensions/builtin/goal/types.ts";
import {
	type StalledWakeSourceItem,
	WAKE_SOURCE_STATE_EVENT,
} from "../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../../src/core/extensions/types.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import type { HistoryReducer } from "../../src/core/session-history-reduce.ts";
import { type Mock, vi } from "vitest";
import {
	type AppendedGoalEntry,
	cleanAssistantStop,
	createSentMessageHarness,
	type GoalHandler,
	type SentMessageHarness,
	runGoalHandlers,
	TestEventBus,
} from "./goal-monitor-test-harness.ts";

type AnyTool = ToolDefinition;
type GoalCommand = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };

export interface GoalWakeStatusUpdate {
	readonly key: string;
	readonly text: string | undefined;
}

export interface GoalWakeCacheKeepAliveSettings {
	readonly enabled: boolean;
	readonly maxRequestsPerSession?: number;
	readonly maxCostUsdPerSession?: number;
	readonly marginSeconds?: number;
}

export interface GoalWakeContextState {
	idle: boolean;
	pendingMessages: boolean;
}

export function createGoalWakeContextState(): GoalWakeContextState {
	return { idle: true, pendingMessages: false };
}

export interface GoalWakeContextOptions {
	readonly threadId: string;
	/** Reuse the same session directory to model reload/resume of one session. */
	readonly sessionDir?: string;
	/** Entries a fork or a reloaded generation reads from the branch. */
	readonly branch?: SessionEntry[];
	readonly notices?: string[];
	readonly statuses?: GoalWakeStatusUpdate[];
	readonly cacheKeepAlive?: GoalWakeCacheKeepAliveSettings;
	readonly goalBackstopMaxSeconds?: number;
	readonly state?: GoalWakeContextState;
}

export interface GoalWakeHarness extends SentMessageHarness {
	readonly tools: Map<string, AnyTool>;
	readonly commands: Map<string, GoalCommand>;
	readonly handlers: Map<string, GoalHandler[]>;
	readonly events: TestEventBus;
	readonly entries: AppendedGoalEntry[];
	/** The live session history `ctx.sessionManager.getBranch()` reads. */
	readonly sessionBranch: SessionEntry[];
	readonly rpcEmitted: { readonly name: string; readonly data: unknown }[];
	readonly rpcHandlers: Map<string, (data: unknown) => unknown>;
	readonly warm: Mock;
}

const CACHE_MODEL: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 8192,
};

const tempDirs: string[] = [];

/**
 * The real goal extension and the real cache-keepalive extension on one public
 * `ExtensionAPI` surface. The suite's other goal harnesses use the same shape;
 * this one adds the cache-keepalive extension so a lanes wait can prove that it
 * adds no warm pings and does not suppress the opt-in keepalive.
 */
export function createGoalWakeHarness(): GoalWakeHarness {
	const tools = new Map<string, AnyTool>();
	const commands = new Map<string, GoalCommand>();
	const handlers = new Map<string, GoalHandler[]>();
	const messages = createSentMessageHarness();
	const events = new TestEventBus();
	const entries: AppendedGoalEntry[] = [];
	const sessionBranch: SessionEntry[] = [];
	let nextEntryId = 0;
	const rpcEmitted: { name: string; data: unknown }[] = [];
	const rpcHandlers = new Map<string, (data: unknown) => unknown>();
	const warm = vi.fn(async (): Promise<WarmPromptCacheResult> => ({
		supported: true,
		usage: { input: 0, output: 0, cacheRead: 45_000, cacheWrite: 0 },
		usageRaw: {},
	}));
	const pi = {
		registerTool: (tool: AnyTool) => tools.set(tool.name, tool),
		registerCommand: (name: string, options: GoalCommand) => commands.set(name, options),
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data?: unknown) => {
			entries.push({ customType, data });
			// The real `pi.appendEntry` lands in the session history; the branch read
			// by status, reset and reload must see the same entry, not a detached copy.
			sessionBranch.push({
				type: "custom",
				id: `append-${nextEntryId++}`,
				parentId: null,
				timestamp: new Date().toISOString(),
				customType,
				data,
			} as SessionEntry);
		},
		on: (event: string, handler: GoalHandler) => {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
		sendMessage: messages.sendMessage,
		events,
		rpc: {
			emit: (name: string, data: unknown) => rpcEmitted.push({ name, data }),
			handle: (name: string, handler: (data: unknown) => unknown) => rpcHandlers.set(name, handler),
		},
		getActiveTools: () => [],
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	goalExtension(pi);
	createCacheKeepAliveExtension({
		warmPromptCache: warm,
		isPromptCachePrewarmModel: () => true,
	})(pi);
	return {
		tools,
		commands,
		handlers,
		events,
		entries,
		sessionBranch,
		rpcEmitted,
		rpcHandlers,
		warm,
		...messages,
	};
}

export async function makeGoalWakeContext(options: GoalWakeContextOptions): Promise<ExtensionContext> {
	const sessionDir = options.sessionDir ?? (await mkdtemp(join(tmpdir(), "senpi-goal-wake-")));
	if (options.sessionDir === undefined) tempDirs.push(sessionDir);
	const branch: SessionEntry[] = options.branch ?? [];
	const notices = options.notices ?? [];
	const statuses = options.statuses ?? [];
	const keepAlive = options.cacheKeepAlive ?? { enabled: false };
	const state = options.state ?? createGoalWakeContextState();
	return {
		hasUI: true,
		cwd: sessionDir,
		model: CACHE_MODEL,
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pendingMessages,
		getPromptCacheSafeWaitSeconds: () => 300,
		getPromptCacheGoalBackstopMaxSeconds: () => options.goalBackstopMaxSeconds,
		getPromptCacheKeepAliveSettings: () => ({
			enabled: keepAlive.enabled,
			maxRequestsPerSession: keepAlive.maxRequestsPerSession ?? 10,
			maxCostUsdPerSession: keepAlive.maxCostUsdPerSession ?? 10,
			marginSeconds: keepAlive.marginSeconds ?? 60,
		}),
		getSystemPrompt: () => "system prompt",
		prepareProviderRequest: async (messages: unknown[]) => ({
			messages,
			transformPayload: async (payload: unknown) => payload,
			transformHeaders: async (headers: unknown) => headers,
		}),
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key", headers: {} }),
		},
		ui: {
			notify: (message: string) => notices.push(message),
			onTerminalInput: () => () => {},
			select: async () => undefined,
			setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
		},
		sessionManager: {
			getSessionFile: () => join(sessionDir, "session.jsonl"),
			getSessionDir: () => sessionDir,
			getSessionId: () => options.threadId,
			getBranch: () => branch,
			reduceHistory: async <S>(reducer: HistoryReducer<S>) => {
				let state = reducer.initial();
				for (const entry of branch) state = reducer.add(state, entry);
				return state;
			},
			buildSessionContext: async () => ({ messages: [] }),
			appendEntry: (entry: SessionEntry) => branch.push(entry),
			appendCustomEntry: (customType: string, data?: unknown) => {
				const id = `custom-${branch.length}`;
				branch.push({
					type: "custom",
					id,
					parentId: null,
					timestamp: new Date().toISOString(),
					customType,
					data,
				} as SessionEntry);
				return id;
			},
		},
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
}

export async function writeActiveGoal(ctx: ExtensionContext, id = "goal-wake"): Promise<Goal> {
	const goal: Goal = {
		id,
		threadId: ctx.sessionManager.getSessionId(),
		objective: "Keep moving",
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
	};
	await writeGoal(
		{
			baseDir: join(ctx.sessionManager.getSessionDir(), "extensions", "goal"),
			threadId: ctx.sessionManager.getSessionId(),
		},
		goal,
	);
	return goal;
}

export async function runGoalWakeCommand(harness: GoalWakeHarness, args: string, ctx: ExtensionContext): Promise<void> {
	const command = harness.commands.get("goal-wake");
	if (command === undefined) throw new Error("The /goal-wake command is not registered");
	await command.handler(args, ctx);
}

export function emitWakeSource(
	harness: GoalWakeHarness,
	source: string,
	activeCount: number,
	extra: {
		readonly kind?: "children" | "background";
		readonly stalled?: readonly StalledWakeSourceItem[];
		readonly items?: readonly unknown[];
	} = {},
): void {
	harness.events.emit(WAKE_SOURCE_STATE_EVENT, { source, activeCount, ...extra });
}

export async function endGoalTurn(
	harness: GoalWakeHarness,
	ctx: ExtensionContext,
	messages = [cleanAssistantStop()],
): Promise<void> {
	await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
	await runGoalHandlers(harness.handlers, "agent_end", { type: "agent_end", messages }, ctx);
}

export function statusText(notices: readonly string[], statuses: readonly GoalWakeStatusUpdate[] = []): string {
	return [...notices, ...statuses.map((update) => update.text ?? "")].join("\n");
}

export async function cleanupGoalWakeTempDirs(): Promise<void> {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
