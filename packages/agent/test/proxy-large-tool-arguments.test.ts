import { type AssistantMessage, type Model, normalizeContext, parseStreamingJson } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamProxy } from "../src/proxy.ts";

const parsed = vi.hoisted(() => ({ chars: 0 }));

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const original = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	return {
		...original,
		parseStreamingJson: (text: string | undefined) => {
			parsed.chars += text?.length ?? 0;
			return original.parseStreamingJson(text);
		},
	};
});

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
		const args = { path: "src/page.ts", content: 'const 이름 = "값 😀";\n'.repeat(400) };
		const json = JSON.stringify(args);
		parsed.chars = 0;

		expect(await finalArguments(json, 24, complete)).toEqual(args);
		expect(parsed.chars).toBeLessThanOrEqual(json.length * 2);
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
