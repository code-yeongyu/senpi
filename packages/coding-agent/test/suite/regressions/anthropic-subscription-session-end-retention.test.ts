import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
	presetAppendDeprecationGuidance,
	resetPresetAppendDeprecation,
} from "../../../src/core/extensions/builtin/anthropic-subscription/guidance.ts";
import type { SdkQueryHandle } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import {
	bindingInvalidationReason,
	forgetBinding,
	getBinding,
	rememberBindingInvalidation,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getOrCreateSession,
	overrideSessionRegistryBoundary,
	resetSessionRegistryBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { registerSessionRegistry } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts";
import { createSessionTurnAttempt } from "../../../src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts";

class ScriptedQuery implements SdkQueryHandle, AsyncIterator<SDKMessage> {
	private done = false;
	private readonly queued: SDKMessage[] = [];
	private readonly readers: Array<(value: IteratorResult<SDKMessage>) => void> = [];

	[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
		return this;
	}

	next(): Promise<IteratorResult<SDKMessage>> {
		const value = this.queued.shift();
		if (value) return Promise.resolve({ value, done: false });
		if (this.done) return Promise.resolve({ value: undefined, done: true });
		return new Promise((resolve) => this.readers.push(resolve));
	}

	emit(message: SDKMessage): void {
		const reader = this.readers.shift();
		if (reader) reader({ value: message, done: false });
		else this.queued.push(message);
	}

	async interrupt(): Promise<void> {}

	close(): void {
		this.done = true;
		for (const reader of this.readers.splice(0)) reader({ value: undefined, done: true });
	}
}

const SESSION_ID = "session-end-retention";
const HASHES = ["turn-hash"];
const userContent = { role: "user", content: "hello" } as const;

type Handler = (event: unknown, ctx: unknown) => unknown;
const handlers = new Map<string, Handler[]>();
registerSessionRegistry({
	on: ((name: string, handler: Handler) => {
		handlers.set(name, [...(handlers.get(name) ?? []), handler]);
	}) as never,
	appendEntry: () => {},
});

async function fire(name: string, event: unknown): Promise<void> {
	const ctx = { sessionManager: { getSessionId: () => SESSION_ID, getSessionFile: () => undefined } };
	for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
}

function startTurn() {
	const query = new ScriptedQuery();
	overrideSessionRegistryBoundary({ queryFactory: () => query });
	const entry = getOrCreateSession({
		senpiSessionId: SESSION_ID,
		accountName: "default",
		modelId: "claude-test",
		toolsetHash: "tools-v1",
		systemPromptHash: "prompt-v1",
		options: {},
	});
	const attempt = createSessionTurnAttempt(entry, userContent, HASHES, undefined, { emit() {} });
	const consuming = (async () => {
		for await (const _message of attempt.messages) {
			// Exhaust the attempt so it records what it would record.
		}
	})();
	return { query, entry, consuming };
}

async function submitted(entry: { inputController: AsyncIterable<SDKUserMessage> }): Promise<SDKUserMessage> {
	const item = await entry.inputController[Symbol.asyncIterator]().next();
	if (item.done) throw new Error("Expected a submitted user message");
	return item.value;
}

async function answeredTurn(): Promise<void> {
	const { query, entry, consuming } = startTurn();
	const message = await submitted(entry);
	const sessionId = entry.sdkSessionId;
	query.emit({ type: "system", subtype: "init", session_id: sessionId } as unknown as SDKMessage);
	query.emit({
		type: "result",
		subtype: "success",
		user_message_uuid: message.uuid,
		uuid: "result",
		session_id: sessionId,
		is_error: false,
		result: "done",
	} as unknown as SDKMessage);
	await consuming;
}

function deprecationArmed(): boolean {
	return presetAppendDeprecationGuidance({ mode: "preset-append", sessionId: SESSION_ID }) === undefined;
}

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	rememberBindingInvalidation(SESSION_ID, undefined);
	resetPresetAppendDeprecation();
	resetSessionRegistryBoundary();
});

describe("anthropic-subscription per-session state after the session ends", () => {
	it("drops the binding, the pending invalidation and the deprecation arm on a real shutdown", async () => {
		await fire("session_start", { reason: "fork" });
		await answeredTurn();
		presetAppendDeprecationGuidance({ mode: "preset-append", sessionId: SESSION_ID });
		expect(getBinding(SESSION_ID)).toBeDefined();
		expect(bindingInvalidationReason(SESSION_ID)).toBe("fork");

		await fire("session_shutdown", { reason: "quit" });

		expect(getBinding(SESSION_ID)).toBeUndefined();
		expect(bindingInvalidationReason(SESSION_ID)).toBeUndefined();
		expect(deprecationArmed()).toBe(false);
	});

	it("keeps the binding across a config reload, which keeps the session", async () => {
		await fire("session_start", { reason: "new" });
		await answeredTurn();

		await fire("session_shutdown", { reason: "reload" });

		expect(getBinding(SESSION_ID)).toBeDefined();
	});

	it("does not let an attempt that settles after the shutdown record the ended session again", async () => {
		await fire("session_start", { reason: "new" });
		const { entry, consuming } = startTurn();
		await submitted(entry);

		await fire("session_shutdown", { reason: "quit" });
		await consuming.catch(() => {});

		expect(getBinding(SESSION_ID)).toBeUndefined();
	});

	it("keeps the extension-removal cause only while the session lives on", async () => {
		const removed = [{ path: "<builtin:claude-sdk-oauth>", resolvedPath: "<builtin:claude-sdk-oauth>" }];
		await fire("session_start", { reason: "new" });
		await fire("session_shutdown", { reason: "new" });
		await fire("session_extensions_removed", { reason: "new", removed });
		expect(bindingInvalidationReason(SESSION_ID)).toBeUndefined();

		await fire("session_start", { reason: "new" });
		await fire("session_extensions_removed", { reason: "reload", removed });
		expect(bindingInvalidationReason(SESSION_ID)).toBe("extensions_removed");
	});
});
