import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";

// senpi#1814: session titles and branch summaries resolved one credential up front and sent it as an explicit key,
// which switches credential rotation off. They must select the account the way the main turn does. Compaction's own
// path is covered by issue-3924-compaction-pooled-sentinel-auth.test.ts.

const API: Api = "openai-completions";
const PROVIDER = "pool-fixture";

const model: Model<Api> = {
	id: "pool-model",
	name: "Pool Model",
	api: API,
	provider: PROVIDER,
	baseUrl: "https://pool.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: API,
		provider: PROVIDER,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

interface Attempt {
	kind: "title" | "summary" | "turn";
	apiKey: string;
}

describe("title and branch summary requests select credentials like the main turn (senpi#1814)", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-1814-"));
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function poolSession(options: { pinned?: string; spentKey?: string; autoTitleSessions: boolean }) {
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		await authStorage.modify(PROVIDER, async () => ({
			type: "api_key",
			key: "key-spent-default",
			...(options.pinned === undefined ? {} : { pinned: options.pinned }),
			order: ["default", "work"],
			accounts: [
				{ name: "default", key: "key-spent-default", source: "login" },
				{ name: "work", key: "key-work", source: "login" },
			],
		}));
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));
		const attempts: Attempt[] = [];
		const respond = (context: Context, apiKey: string | undefined) => {
			const systemPrompt = getCurrentSystemPrompt(normalizeContext(context).messages);
			const last = context.messages.at(-1);
			const lastText = last && Array.isArray(last.content) ? JSON.stringify(last.content) : String(last?.content);
			const kind: Attempt["kind"] = systemPrompt.includes("<title>")
				? "title"
				: /summar/i.test(lastText)
					? "summary"
					: "turn";
			attempts.push({ kind, apiKey: apiKey ?? "missing" });
			const message = assistant(kind === "title" ? "<title>Pooled Account</title>" : "## Goal\nok");
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (apiKey === options.spentKey) {
					const error: AssistantMessage = {
						...message,
						content: [],
						stopReason: "error",
						errorMessage: "429 The usage limit has been reached",
					};
					stream.push({ type: "error", reason: "error", error });
					return;
				}
				stream.push({ type: "start", partial: { ...message, content: [] } } satisfies AssistantMessageEvent);
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
		modelRegistry.registerProvider(PROVIDER, {
			api: API,
			streamSimple: (_model, context, options) => respond(context, options?.apiKey),
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } }),
			sessionManager: SessionManager.inMemory(cwd),
			autoTitleSessions: options.autoTitleSessions,
		});
		return { session, attempts };
	}

	const keysOf = (attempts: readonly Attempt[], kind: Attempt["kind"]) =>
		attempts.filter((attempt) => attempt.kind === kind).map((attempt) => attempt.apiKey);

	async function promptUntilTitled({ session }: Awaited<ReturnType<typeof poolSession>>) {
		const named = new Promise<void>((resolve, reject) => {
			const deadline = setTimeout(() => reject(new Error("the session got no title within 5s")), 5_000);
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "session_info_changed") return;
				clearTimeout(deadline);
				unsubscribe();
				resolve();
			});
		});
		named.catch(() => undefined);
		await session.prompt("rename the pooled account in the settings page");
		await named;
	}

	it("sends the session title request with the pinned account's key", async () => {
		const pool = await poolSession({ pinned: "work", autoTitleSessions: true });
		try {
			await promptUntilTitled(pool);
		} finally {
			pool.session.dispose();
		}
		expect(keysOf(pool.attempts, "turn")).toEqual(["key-work"]);
		expect(keysOf(pool.attempts, "title")).toEqual(["key-work"]);
	});

	it("titles the session on the next account when the default one is spent", async () => {
		const pool = await poolSession({ spentKey: "key-spent-default", autoTitleSessions: true });
		try {
			await promptUntilTitled(pool);
			expect(pool.session.sessionManager.getSessionName()).toBe("Pooled Account");
		} finally {
			pool.session.dispose();
		}
		expect(keysOf(pool.attempts, "title").at(-1)).toBe("key-work");
	});

	it("sends the branch summary request with the pinned account's key", async () => {
		const pool = await poolSession({ pinned: "work", autoTitleSessions: false });
		try {
			const target = pool.session.sessionManager.appendMessage({
				role: "user",
				content: "first branch",
				timestamp: Date.now(),
			});
			pool.session.sessionManager.appendMessage(assistant("first reply"));
			pool.session.sessionManager.appendMessage({ role: "user", content: "abandoned work", timestamp: Date.now() });
			pool.session.sessionManager.appendMessage(assistant("abandoned reply"));
			const result = await pool.session.navigateTree(target, { summarize: true });
			expect(result.summaryEntry?.summary).toContain("ok");
		} finally {
			pool.session.dispose();
		}
		expect(pool.attempts.map((attempt) => attempt.apiKey)).toEqual(["key-work"]);
	});
});
