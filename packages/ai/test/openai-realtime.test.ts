import { afterEach, expect, it, vi } from "vitest";
import { openRealtimeSession, type RealtimeEvent } from "../src/api/openai-realtime.ts";

class Socket extends EventTarget {
	static current: Socket;
	readonly sent: unknown[] = [];
	closed = false;
	readonly url: string;
	readonly options: { headers: Record<string, string> };
	constructor(url: string, options: { headers: Record<string, string> }) {
		super();
		this.url = url;
		this.options = options;
		Socket.current = this;
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	receive(data: object) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
	}
	close() {
		this.closed = true;
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
});

function start() {
	vi.stubGlobal("WebSocket", Socket);
	const events: RealtimeEvent[] = [];
	const controller = new AbortController();
	const ready = openRealtimeSession({
		baseUrl: "https://example.org/prefix/v1/",
		apiKey: "fixture",
		model: "gpt-6.3-astra",
		signal: controller.signal,
		onEvent: (event) => events.push(event),
	});
	const socket = Socket.current;
	socket.dispatchEvent(new Event("open"));
	return { socket, ready, events, controller };
}

// #8834: a successful HTTP upgrade can still be followed by invalid_model.
it("rejects a provider refusal before readiness without changing the model", async () => {
	const { socket, ready } = start();
	expect(socket.url).toBe("wss://example.org/prefix/v1/realtime?model=gpt-6.3-astra");
	expect(new Headers(socket.options.headers).get("authorization")).toBe("Bearer fixture");
	socket.receive({ type: "error", error: { code: "invalid_model", message: "unsupported" } });
	await expect(ready).rejects.toThrow("invalid_model");
	expect(socket.closed).toBe(true);
});

it("streams PCM, both transcript directions and handoffs until abort", async () => {
	const { socket, ready, events, controller } = start();
	socket.receive({ type: "session.created" });
	expect(socket.sent).toMatchObject([
		{ type: "session.update", session: { audio: { input: { format: { type: "audio/pcm", rate: 24000 } } } } },
	]);
	socket.receive({ type: "session.updated", session: { id: "rt" } });
	const session = await ready;
	session.send({ type: "audio", data: "AAA=" });
	socket.receive({ type: "conversation.output_audio.delta", data: "AAA=", sample_rate: 16000, channels: 1 });
	socket.receive({ type: "response.output_audio.delta", delta: "AQI=", item_id: "i" });
	socket.receive({ type: "conversation.input_transcript.turn_marked", transcript: "hello" });
	socket.receive({ type: "response.output_audio_transcript.delta", delta: "hi" });
	socket.receive({ type: "conversation.handoff.requested", handoff_id: "h", item_id: "i", input_transcript: "help" });
	session.send({ type: "handoff", handoffId: "h", text: "ok" });
	expect(socket.sent.slice(1)).toEqual([
		{ type: "input_audio_buffer.append", audio: "AAA=" },
		{ type: "conversation.handoff.append", handoff_id: "h", output_text: "ok" },
	]);
	controller.abort();
	expect(socket.closed).toBe(true);
	expect(() => session.send({ type: "respond" })).toThrow();
	expect(events).toMatchObject([
		{ type: "updated", sessionId: "rt" },
		{ type: "audio", data: "AAA=", sampleRate: 16000, channels: 1 },
		{ type: "audio", data: "AQI=", sampleRate: 24000, itemId: "i" },
		{ type: "input_done", text: "hello" },
		{ type: "output_delta", text: "hi" },
		{ type: "handoff", handoffId: "h", itemId: "i", text: "help" },
		{ type: "closed" },
	]);
});
