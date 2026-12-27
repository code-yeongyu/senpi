import type { ProviderHeaders } from "../types.ts";
import { resolveOpenAIClientAuth } from "./openai-client-auth.ts";

export type RealtimeInput =
	| { type: "audio"; data: string }
	| { type: "text"; text: string; role?: "user" | "assistant" }
	| { type: "commit" | "respond" | "cancel" | "clear" }
	| { type: "handoff"; handoffId: string; text: string }
	| { type: "function_output"; callId: string; text: string };

export type RealtimeEvent =
	| { type: "updated"; sessionId: string }
	| { type: "audio"; data: string; sampleRate: number; channels: number; samplesPerChannel?: number; itemId?: string }
	| { type: "input_delta" | "input_done" | "output_delta" | "output_done"; text: string; itemId?: string }
	| { type: "item_added"; item: unknown }
	| { type: "item_done"; itemId: string }
	| { type: "handoff"; handoffId: string; itemId: string; text: string }
	| { type: "response_done"; status: string }
	| { type: "error"; message: string; code?: string }
	| { type: "closed"; code: number };

export interface RealtimeSession {
	send(input: RealtimeInput): void;
	close(): void;
}

export interface RealtimeOptions {
	model: string;
	baseUrl: string;
	apiKey?: string;
	headers?: ProviderHeaders;
	instructions?: string;
	voice?: string;
	manualTurn?: boolean;
	transcriptionModel?: string;
	signal?: AbortSignal;
	onEvent(event: RealtimeEvent): void;
}

const PCM_RATE = 24000;

function outbound(input: RealtimeInput) {
	switch (input.type) {
		case "audio":
			return { type: "input_audio_buffer.append", audio: input.data };
		case "text": {
			const role = input.role ?? "user";
			const content = [{ type: role === "assistant" ? "output_text" : "input_text", text: input.text }];
			return { type: "conversation.item.create", item: { type: "message", role, content } };
		}
		case "function_output":
			return {
				type: "conversation.item.create",
				item: { type: "function_call_output", call_id: input.callId, output: input.text },
			};
		case "handoff":
			return { type: "conversation.handoff.append", handoff_id: input.handoffId, output_text: input.text };
		case "commit":
			return { type: "input_audio_buffer.commit" };
		case "respond":
			return { type: "response.create" };
		case "cancel":
			return { type: "response.cancel" };
		case "clear":
			return { type: "input_audio_buffer.clear" };
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(value: unknown): RealtimeEvent | undefined {
	if (!record(value)) return;
	const itemId = typeof value.item_id === "string" ? value.item_id : undefined;
	const { delta, transcript, item, session, response } = value;
	switch (value.type) {
		case "session.updated":
			if (record(session) && typeof session.id === "string") return { type: "updated", sessionId: session.id };
			break;
		case "conversation.output_audio.delta":
		case "response.audio.delta":
		case "response.output_audio.delta": {
			const data = delta ?? value.data;
			const legacy = value.type === "conversation.output_audio.delta";
			const sampleRate = legacy ? value.sample_rate : PCM_RATE;
			const channels = legacy ? (value.channels ?? value.num_channels) : 1;
			if (typeof data !== "string" || typeof sampleRate !== "number" || typeof channels !== "number") return;
			const samplesPerChannel =
				typeof value.samples_per_channel === "number" ? value.samples_per_channel : undefined;
			return { type: "audio", data, sampleRate, channels, samplesPerChannel, itemId };
		}
		case "conversation.input_transcript.delta":
		case "conversation.item.input_audio_transcription.delta":
			if (typeof delta === "string") return { type: "input_delta", text: delta, itemId };
			break;
		case "conversation.input_transcript.turn_marked":
		case "conversation.item.input_audio_transcription.completed":
			if (typeof transcript === "string") return { type: "input_done", text: transcript, itemId };
			break;
		case "conversation.output_transcript.delta":
		case "response.output_text.delta":
		case "response.output_audio_transcript.delta":
			if (typeof delta === "string") return { type: "output_delta", text: delta, itemId };
			break;
		case "response.output_audio_transcript.done":
		case "response.output_text.done": {
			const text = transcript ?? value.text;
			if (typeof text === "string") return { type: "output_done", text, itemId };
			break;
		}
		case "conversation.item.added":
			if (record(item)) return { type: "item_added", item };
			break;
		case "conversation.item.done":
			if (record(item) && typeof item.id === "string") return { type: "item_done", itemId: item.id };
			break;
		case "conversation.handoff.requested":
			if (typeof value.handoff_id === "string" && itemId && typeof value.input_transcript === "string")
				return { type: "handoff", handoffId: value.handoff_id, itemId, text: value.input_transcript };
			break;
		case "response.done":
			if (record(response) && typeof response.status === "string")
				return { type: "response_done", status: response.status };
			break;
		case "error": {
			const error = record(value.error) ? value.error : value;
			return {
				type: "error",
				code: typeof error.code === "string" ? error.code : undefined,
				message: typeof error.message === "string" ? error.message : "Realtime provider error",
			};
		}
	}
}

/** Resolves on session.updated, never on the HTTP upgrade. Frames are base64 PCM16 mono at 24 kHz. */
export async function openRealtimeSession(options: RealtimeOptions): Promise<RealtimeSession> {
	const { signal, onEvent, model } = options;
	signal?.throwIfAborted();
	const url = new URL(options.baseUrl);
	if (url.protocol === "https:") url.protocol = "wss:";
	if (url.protocol === "http:") url.protocol = "ws:";
	url.pathname = `${url.pathname.replace(/\/(?:responses|realtime)?\/?$/, "")}/realtime`;
	url.searchParams.set("model", model);
	const auth = resolveOpenAIClientAuth("openai", options.apiKey, options.headers);
	const headers = new Headers({ Authorization: `Bearer ${auth.apiKey}` });
	for (const [name, value] of Object.entries(auth.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	// Bun and Node support headers on the server-side constructor, unlike the DOM signature.
	const Socket = globalThis.WebSocket as unknown as new (
		url: string,
		init: { headers: Record<string, string> },
	) => WebSocket;
	const socket = new Socket(url.href, { headers: Object.fromEntries(headers) });
	return new Promise((resolve, reject) => {
		let ready = false;
		let closed = false;
		const timeout = setTimeout(() => finish(1006, "Realtime session setup timed out"), 15000);
		const abort = () => finish(1000, "Realtime session aborted");
		function finish(code: number, reason?: string) {
			if (closed) return;
			closed = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
			socket.close();
			if (!ready) reject(new Error(reason ?? `Realtime closed during setup (${code})`));
			else onEvent({ type: "closed", code });
		}
		signal?.addEventListener("abort", abort, { once: true });
		socket.addEventListener("close", (event) => finish(event.code));
		socket.addEventListener("error", () => finish(1006, "Realtime WebSocket error"));
		socket.addEventListener("open", () => {
			if (closed) return;
			const pcm = { type: "audio/pcm", rate: PCM_RATE };
			const input = {
				format: pcm,
				turn_detection: options.manualTurn
					? null
					: { type: "server_vad", interrupt_response: true, create_response: true },
				transcription: options.transcriptionModel ? { model: options.transcriptionModel } : undefined,
			};
			const session = {
				type: "realtime",
				instructions: options.instructions,
				output_modalities: ["audio"],
				audio: { input, output: { format: pcm, voice: options.voice } },
			};
			try {
				socket.send(JSON.stringify({ type: "session.update", session }));
			} catch {
				finish(1006, "Could not send Realtime session update");
			}
		});
		socket.addEventListener("message", (message) => {
			if (closed) return;
			let event: RealtimeEvent | undefined;
			try {
				event = decode(JSON.parse(message.data));
			} catch {
				return finish(1002, "Invalid Realtime JSON");
			}
			if (!event) return;
			if (!ready && event.type === "error") return finish(1006, `${event.code ?? "error"}: ${event.message}`);
			if (!ready && event.type === "updated") {
				clearTimeout(timeout);
				ready = true;
				resolve({
					send(input) {
						if (closed) throw new Error("Realtime session closed");
						socket.send(JSON.stringify(outbound(input)));
					},
					close: () => finish(1000),
				});
			}
			onEvent(event);
		});
	});
}
