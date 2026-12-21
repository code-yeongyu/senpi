import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { catalogModel } from "../../../ai/test/catalog-model.ts";
import { createRpcConnectionHandler } from "../../src/modes/rpc/connection-handler.ts";
import { makeHarness, makeSink } from "./rpc-connection-harness.ts";

// #8834: exercise real auth resolution and JSONL dispatch; replace only the network.
it("keeps Realtime on the configured provider and releases audio when the RPC connection ends", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rt-"));
	const harness = makeHarness(dir);
	const { runtimeHost, authStorage } = harness;
	const collected = makeSink();
	const handler = createRpcConnectionHandler(runtimeHost, collected.sink, { realtimeAudio: true });
	const send = async (id: string, input: unknown) => {
		await handler.handleInputLine(JSON.stringify({ id, type: "realtime", input }));
		return collected.waitFor((record) => record.id === id);
	};
	const sent: unknown[] = [];
	const close = vi.fn();
	let endpoint = "";
	class Socket extends EventTarget {
		close = close;
		constructor(url: string) {
			super();
			endpoint = url;
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(raw: string) {
			const frame = JSON.parse(raw);
			sent.push(frame);
			const event =
				frame.type === "session.update"
					? { type: "session.updated", session: { id: "provider-session" } }
					: { type: "response.output_audio.delta", delta: "AQI=" };
			this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
		}
	}
	vi.stubGlobal("WebSocket", Socket);
	try {
		await handler.ready;
		expect(await send("wrong", { type: "start" })).toMatchObject({
			success: false,
			error: expect.stringContaining("OpenAI"),
		});
		authStorage.setRuntimeApiKey("openai", "fixture");
		const responses = catalogModel(
			"openai",
			"openai-responses",
			(candidate) => candidate.upstreamModelId === undefined,
			"no upstream id",
		);
		const model = runtimeHost.session.modelRegistry.find("openai", responses.id);
		if (!model) throw new Error(`Missing ${responses.id} in the registry`);
		await runtimeHost.session.setModel(model);
		expect(await send("start", { type: "start", baseUrl: "https://example.invalid" })).toMatchObject({
			success: true,
		});
		expect(new URL(endpoint).hostname).toBe(new URL(model.baseUrl).hostname);
		expect(new URL(endpoint).searchParams.get("model")).toBe(model.id);
		expect(await send("invalid", { type: "audio" })).toMatchObject({ success: false });
		expect(await send("audio", { type: "audio", data: "AAA=" })).toMatchObject({ success: true });
		expect(sent[1]).toEqual({ type: "input_audio_buffer.append", audio: "AAA=" });
		expect(
			await collected.waitFor((r) => r.type === "realtime_event" && (r.event as { type: string }).type === "audio"),
		).toMatchObject({
			event: { data: "AQI=", sampleRate: 24000 },
		});
	} finally {
		await handler.dispose();
		vi.unstubAllGlobals();
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
	expect(close).toHaveBeenCalledOnce();
});
