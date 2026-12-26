import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { BenchError } from "./errors.ts";
import { property } from "./json.ts";
import type { ModelMessage, ModelRequest } from "./path.ts";

const REQUEST_START = "http.server.request.start";

interface RecordingServer {
	readonly port: number;
	/** Grows by one parsed request as each has fully arrived. The driver empties it once a request is summarized. */
	readonly requests: object[];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => String(property(part, "text") ?? "")).join("\n") : "";
}

/** Length `textOf(content)` has, without building the joined string for a whole session context. */
function charsOf(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const part of content) chars += String(property(part, "text") ?? "").length;
	return chars + Math.max(0, content.length - 1);
}

interface RequestSummary {
	readonly messageCount: number;
	readonly textChars: number;
	readonly last: ModelMessage | undefined;
}

/** Counts the messages and text of a request body and keeps only its last message. */
function summaryOf(rawMessages: unknown): RequestSummary {
	if (!Array.isArray(rawMessages)) return { messageCount: 0, textChars: 0, last: undefined };
	let textChars = 0;
	for (const message of rawMessages) textChars += charsOf(property(message, "content"));
	const lastRaw: unknown = rawMessages.length > 0 ? rawMessages[rawMessages.length - 1] : undefined;
	const last =
		lastRaw === undefined
			? undefined
			: { role: String(property(lastRaw, "role")), text: textOf(property(lastRaw, "content")) };
	return { messageCount: rawMessages.length, textChars, last };
}

/** Dates every request of a fake model server and its answer, from the events node:http publishes about itself. */
export class RequestLog implements Disposable {
	readonly #server: RecordingServer;
	readonly #turns: PromiseWithResolvers<ModelRequest>[] = [];
	readonly #posts: { readonly at: number; readonly tools: boolean }[] = [];
	#received = 0;

	constructor(server: RecordingServer) {
		this.#server = server;
		subscribe(REQUEST_START, this.#observe);
	}

	/** Resolves with agent turn number `turn`, counted from 1, once its request has fully arrived. */
	turn(turn: number): Promise<ModelRequest> {
		return this.#slot(turn - 1).promise;
	}

	/** Requests that arrived in [from, to] and are not agent turns (title generation and other side jobs). */
	sideRequestsBetween(from: number, to: number): number {
		let count = 0;
		for (const post of this.#posts) if (!post.tools && post.at >= from && post.at <= to) count++;
		return count;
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
		const rawMessages = property(request, "messages");
		const first = Array.isArray(rawMessages) && rawMessages.length > 0 ? textOf(property(rawMessages[0], "content")) : "";
		// Side jobs of omo (a session title, a memory reflection run) are not agent turns, even when they carry tools.
		const sideJob = first.includes("Generate a concise title") || /^---\s*\nname:\s*reflection/m.test(first);
		const tools = Array.isArray(property(request, "tools")) && !sideJob;
		const summary = summaryOf(rawMessages);
		const raw = property(request, "raw");
		const bytes = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : 0;
		// The fake server keeps each parsed body and its raw text in `requests`; a long session context is tens of
		// megabytes per request, so drop the entry as soon as its summary is taken.
		if (this.#server.requests.length > 0) this.#server.requests.length = 0;
		this.#posts.push({ at: receivedAt, tools });
		if (!tools) return;
		this.#slot(this.#received++).resolve({ receivedAt, answeredAt, bytes, ...summary });
	}

	#slot(index: number): PromiseWithResolvers<ModelRequest> {
		const slot = this.#turns[index] ?? Promise.withResolvers<ModelRequest>();
		this.#turns[index] = slot;
		return slot;
	}
}
