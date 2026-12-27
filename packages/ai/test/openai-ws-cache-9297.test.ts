import { afterEach, describe, expect, it, vi } from "vitest";
import { closeChatGptSubscriptionWebSocketSessions, stream as streamCodex } from "../src/api/openai-codex-responses.ts";
import {
	type CachedWebSocketConnection,
	closeOpenAIResponsesWebSocketSessions,
	getOpenAIResponsesWebSocketCacheSize,
	scheduleSessionWebSocketExpiry,
	stream as streamResponses,
} from "../src/api/openai-responses.ts";
import type { Context, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type Listener = (event: unknown) => void;
type SocketRecord = {
	closeCount: number;
	listeners: Map<string, Set<Listener>>;
	readyState: number;
	sent: boolean;
	emit: (type: string, event: unknown) => void;
};
const sockets: SocketRecord[] = [];

class ControlledWebSocket {
	private readonly record: SocketRecord;
	constructor() {
		this.record = {
			closeCount: 0,
			listeners: new Map(),
			readyState: 1,
			sent: false,
			emit: (type, event) => this.emit(type, event),
		};
		sockets.push(this.record);
		queueMicrotask(() => this.emit("open", {}));
	}
	get readyState(): number {
		return this.record.readyState;
	}
	send(): void {
		this.record.sent = true;
	}
	close(): void {
		this.record.readyState = 3;
		this.record.closeCount += 1;
	}
	addEventListener(type: string, listener: Listener): void {
		const listeners = this.record.listeners.get(type) ?? new Set<Listener>();
		listeners.add(listener);
		this.record.listeners.set(type, listeners);
	}
	removeEventListener(type: string, listener: Listener): void {
		this.record.listeners.get(type)?.delete(listener);
	}
	emit(type: string, event: unknown): void {
		for (const listener of this.record.listeners.get(type) ?? []) listener(event);
	}
}

const model = {
	id: "gpt-5.5",
	name: "GPT-5.5",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 128000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"openai-responses">;
const codexModel = {
	...model,
	api: "openai-codex-responses",
	provider: "chatgpt-subscription",
	baseUrl: "https://chatgpt.com/backend-api",
} satisfies Model<"openai-codex-responses">;
const context: Context = { systemPrompt: "", messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const token =
	"aaa." +
	Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } })).toString(
		"base64",
	) +
	".bbb";

async function waitForSent(index: number): Promise<void> {
	return new Promise((resolve) => {
		const check = () => {
			if (sockets[index]?.sent) resolve();
			else queueMicrotask(check);
		};
		check();
	});
}

async function complete(index: number): Promise<void> {
	const socket = sockets[index];
	if (!socket) throw new Error("missing socket");
	socket.emit("message", {
		data: JSON.stringify({
			type: "response.completed",
			response: {
				id: "resp_" + index,
				status: "completed",
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		}),
	});
	await Promise.resolve();
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
	sockets.length = 0;
	closeChatGptSubscriptionWebSocketSessions();
	closeOpenAIResponsesWebSocketSessions();
});

describe("senpi#9297 WebSocket cache races", () => {
	it("keeps a busy Codex socket open when a new routing hint arrives", async () => {
		vi.stubGlobal("WebSocket", ControlledWebSocket);
		const first = streamCodex(codexModel, normalizeContext(context), {
			apiKey: token,
			sessionId: "session-9297",
			transport: "websocket-cached",
		});
		await waitForSent(0);
		const second = streamCodex(codexModel, normalizeContext(context), {
			apiKey: token,
			sessionId: "session-9297",
			serviceTier: "fast",
			transport: "websocket-cached",
		});
		await waitForSent(1);
		expect(sockets).toHaveLength(2);
		expect(sockets[0]?.closeCount).toBe(0);
		await complete(1);
		await complete(0);
		await expect(first.result()).resolves.toMatchObject({ stopReason: "stop" });
		await expect(second.result()).resolves.toMatchObject({ stopReason: "stop" });
	});
	it("does not let an older Responses release or idle timer erase a newer live cache entry", async () => {
		vi.useFakeTimers();
		const staleSocket = new ControlledWebSocket();
		const staleEntry: CachedWebSocketConnection = { socket: staleSocket, busy: false };
		scheduleSessionWebSocketExpiry("session-9297", staleEntry);
		vi.stubGlobal("WebSocket", ControlledWebSocket);
		const first = streamResponses(model, normalizeContext(context), {
			apiKey: "test-key",
			sessionId: "session-9297",
			transport: "websocket",
		});
		await waitForSent(1);
		const second = streamResponses(model, normalizeContext(context), {
			apiKey: "test-key",
			sessionId: "session-9297",
			transport: "websocket",
		});
		await waitForSent(2);
		expect(sockets).toHaveLength(3);
		await complete(1);
		await expect(first.result()).resolves.toMatchObject({ stopReason: "stop" });
		expect(getOpenAIResponsesWebSocketCacheSize()).toBe(1);
		vi.advanceTimersByTime(5 * 60 * 1000 + 1);
		expect(getOpenAIResponsesWebSocketCacheSize()).toBe(1);
		await complete(2);
		await expect(second.result()).resolves.toMatchObject({ stopReason: "stop" });
	});
});
