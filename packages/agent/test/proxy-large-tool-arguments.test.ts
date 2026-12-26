import {
	type AssistantMessage,
	EventStream,
	type Model,
	normalizeContext,
	parseStreamingJson,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamProxy } from "../src/proxy.ts";

const model = {
	id: "proxy-test",
	api: "openai-responses",
	provider: "test",
} as Model<"openai-responses">;

const usage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function finalArguments(json: string, size: number, ending: readonly unknown[]): Promise<unknown> {
	const deltas = Array.from({ length: Math.ceil(json.length / size) }, (_, index) =>
		json.slice(index * size, (index + 1) * size),
	);
	const events = [
		{ type: "start" },
		{ type: "toolcall_start", contentIndex: 0, id: "call", toolName: "write" },
		...deltas.map((delta) => ({ type: "toolcall_delta", contentIndex: 0, delta })),
		...ending,
	];
	vi.stubGlobal(
		"fetch",
		async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")),
	);
	const message = await streamProxy(model, normalizeContext({ messages: [] }), {
		authToken: "test-token",
		proxyUrl: "https://proxy.example.test",
	}).result();
	const call = message.content[0];
	if (call?.type !== "toolCall") throw new Error("Expected a tool call");
	return call.arguments;
}

const complete = [
	{ type: "toolcall_end", contentIndex: 0 },
	{ type: "done", reason: "toolUse", usage },
];

afterEach(() => {
	vi.unstubAllGlobals();
});

// senpi#9550: the proxy client parsed all of a call's arguments again for every piece that arrived.
describe("streamProxy tool-call arguments", () => {
	it("reads a large argument once", async () => {
		const line = 'const 이름 = "값 😀";\n';
		const args = { path: "src/page.ts", content: line.repeat(400) };
		const json = JSON.stringify(args);
		// The spy also sees the proxy's event lines, and source maps when Vitest formats an error stack. Only the streamed
		// text holds `line` twice in a row.
		const streamedText = JSON.stringify(line.repeat(2)).slice(1, -1);
		const parse = JSON.parse;
		let scannedChars = 0;
		const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			if (text.includes(streamedText)) scannedChars += text.length;
			return parse(text, reviver);
		});

		expect(await finalArguments(json, 24, complete)).toEqual(args);
		spy.mockRestore();
		expect(scannedChars).toBeLessThanOrEqual(json.length * 2);
	});

	it("publishes after every piece what a full parse gives", async () => {
		for (const text of [
			'{"path":"a/b.ts","content":"x\\n\\t\\"q\\"\\u00e9한😀","count":42,"ok":true,"tags":["a",{"b":null}]}',
			'{"path":"a","content":"cut\\u12',
			'{"path":"a"}}',
		]) {
			const published: unknown[] = [];
			const push = EventStream.prototype.push;
			const spy = vi.spyOn(EventStream.prototype, "push").mockImplementation(function (
				this: EventStream<unknown>,
				event,
			) {
				const { type, partial } = event as { type: string; partial: AssistantMessage };
				const block = type === "toolcall_delta" ? partial.content[0] : undefined;
				if (block?.type === "toolCall") published.push(structuredClone(block.arguments));
				push.call(this, event);
			});

			await finalArguments(text, 1, complete);
			spy.mockRestore();

			expect(published).toEqual(
				Array.from({ length: text.length }, (_, index) => parseStreamingJson(text.slice(0, index + 1))),
			);
		}
	});

	it.each([
		["a finished call", complete],
		["an error event", [{ type: "error", reason: "error", errorMessage: "overloaded", usage }]],
		["a dropped connection", []],
	])("gives broken JSON the arguments a full parse gives after %s", async (_name, ending) => {
		for (const broken of ['{"path":"a","content":"\\ud83d\\ue00]"}', '{"path":"a","content":"cut \\u12']) {
			expect(await finalArguments(broken, 3, ending)).toEqual(parseStreamingJson(broken));
		}
	});
});
