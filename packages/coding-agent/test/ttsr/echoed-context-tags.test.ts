import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { EchoedTagScanner, withoutEchoedTails } from "../../src/core/echoed-context-tags.ts";
import { collapseDetector } from "../../src/core/extensions/builtin/ttsr/detectors/collapse.ts";
import type { TtsrStreamSource } from "../../src/core/extensions/builtin/ttsr/types.ts";

const ANSWER = "The build is green.";

function cutWhileStreaming(text: string, chunk: number): number | undefined {
	const scanner = new EchoedTagScanner();
	for (let at = 0; at < text.length; at += chunk) {
		const cut = scanner.push(text.slice(at, at + chunk));
		if (cut !== undefined) return cut;
	}
	return undefined;
}

function cutWhenFinished(text: string): number | undefined {
	const scanner = new EchoedTagScanner();
	scanner.push(text);
	return scanner.finish();
}

function reply(text: string, model = "gemini-4-test"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text, textSignature: "signed" }],
		api: "google-generative-ai",
		provider: "google",
		model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

// senpi#10148
describe("echoed context tags", () => {
	it.each([1, 7, 4096])("cuts at the first tag once a second one follows, in chunks of %i", (chunk) => {
		const text = `${ANSWER}\n<environment_context/>\n(Done.)\n\n<system-reminder>\nStop.\n`;
		expect(cutWhileStreaming(text, chunk)).toBe(ANSWER.length + 1);
	});

	it("needs a finished reply before one tag is enough", () => {
		const text = `${ANSWER}\n<environment_context/>\n(Done.)`;
		expect(cutWhileStreaming(text, 5)).toBeUndefined();
		expect(cutWhenFinished(text)).toBe(ANSWER.length + 1);
	});

	it.each([
		["a fenced example", "Example:\n```xml\n<system-reminder>\nx\n</system-reminder>\n```"],
		["an indented example", "Example:\n\n    <system-reminder>\n    x\n    </system-reminder>"],
		["a quoted example", "> <system-reminder>\n> </system-reminder>"],
		["an inline mention", "The engine writes `<system-reminder>` and <environment_context/> itself."],
		["other markup", "<details>\n<summary>\nx\n</summary>\n</details>"],
		["an answer that goes on", `<environment_context/>\n${"The answer goes on after the tag. ".repeat(4)}`],
	])("leaves %s alone", (_name, text) => {
		expect(cutWhenFinished(text)).toBeUndefined();
	});

	it("cleans stored replies of the affected models for the request and keeps every message in place", () => {
		const echoed = `${ANSWER}\n<environment_context/>\nSTOP.`;
		const messages = [
			reply(echoed),
			reply("<environment_context/>\nSTOP."),
			reply(echoed, "claude-test"),
			reply(ANSWER),
		];
		const before = structuredClone(messages);

		const cleaned = withoutEchoedTails(messages);

		expect(cleaned.map((message) => (message.role === "assistant" ? message.content : undefined))).toEqual([
			[{ type: "text", text: ANSWER }],
			[{ type: "text", text: "(no answer)" }],
			before[2]?.content,
			before[3]?.content,
		]);
		expect(messages).toEqual(before);
		expect(withoutEchoedTails(cleaned)).toBe(cleaned);
	});
});

describe("long line cycles", () => {
	const block = Array.from({ length: 21 }, (_, line) => `step ${"abcdefghijklmnopqrstu"[line]}.`).join("\n\n");

	function firstMatch(source: TtsrStreamSource, text: string) {
		return collapseDetector.checkDelta(collapseDetector.createState(), text, {
			source,
			streamKey: "s",
			generation: 0,
		});
	}

	it.each(["text", "thinking"] as const)("catches a 21-line cycle with blank lines in %s", (source) => {
		const match = firstMatch(source, `Intro\n${`${block}\n\n`.repeat(8)}`);
		expect(match?.detail).toMatchObject({ mechanism: "line-cycle", period: 21, cycles: 6 });
		expect(match?.garbageStartOffset).toBe(`Intro\n${block}\n\n`.length);
	});

	it("leaves the same cycle in tool arguments alone", () => {
		expect(firstMatch("tool", `${block}\n\n`.repeat(8))).toBeNull();
	});
});
