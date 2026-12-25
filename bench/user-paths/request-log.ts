import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { BenchError } from "./errors.ts";
import { property } from "./json.ts";
import type { ModelMessage, ModelRequest } from "./path.ts";

const REQUEST_START = "http.server.request.start";

interface RecordingServer {
	readonly port: number;
	/** Grows by one parsed request as each has fully arrived. */
	readonly requests: readonly object[];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => String(property(part, "text") ?? "")).join("\n") : "";
}

function messagesOf(request: unknown): readonly ModelMessage[] {
	const messages = property(request, "messages");
	if (!Array.isArray(messages)) return [];
	return messages.map((message) => ({
		role: String(property(message, "role")),
		text: textOf(property(message, "content")),
	}));
}

/** Dates every request of a fake model server and its answer, from the events node:http publishes about itself. */
export class RequestLog implements Disposable {
	readonly #server: RecordingServer;
	readonly #turns: PromiseWithResolvers<ModelRequest>[] = [];
	#received = 0;

	constructor(server: RecordingServer) {
		this.#server = server;
		subscribe(REQUEST_START, this.#observe);
	}

	/** Resolves with agent turn number `turn`, counted from 1, once its request has fully arrived. */
	turn(turn: number): Promise<ModelRequest> {
		return this.#slot(turn - 1).promise;
	}

	[Symbol.dispose](): void {
		unsubscribe(REQUEST_START, this.#observe);
	}

	readonly #observe = (event: unknown): void => {
		const request = property(event, "request");
		const response = property(event, "response");
		if (!(request instanceof IncomingMessage) || !(response instanceof ServerResponse)) {
			throw new BenchError(`${REQUEST_START} did not carry a request and a response`);
		}
		if (request.socket.localPort !== this.#server.port || request.method !== "POST") return;
		const answered = Promise.withResolvers<number>();
		response.once("finish", () => answered.resolve(performance.now()));
		// This listener is the first one, so it runs before the server parses the body and records it.
		request.once("end", () => {
			const receivedAt = performance.now();
			const index = this.#server.requests.length;
			queueMicrotask(() => this.#record(this.#server.requests[index], receivedAt, answered.promise));
		});
	};

	#record(request: unknown, receivedAt: number, answeredAt: Promise<number>): void {
		// Side jobs such as titling a session offer no tools. They are not agent turns.
		if (!Array.isArray(property(request, "tools"))) return;
		this.#slot(this.#received++).resolve({ receivedAt, answeredAt, messages: messagesOf(request) });
	}

	#slot(index: number): PromiseWithResolvers<ModelRequest> {
		const slot = this.#turns[index] ?? Promise.withResolvers<ModelRequest>();
		this.#turns[index] = slot;
		return slot;
	}
}
