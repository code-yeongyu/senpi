import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { EchoedTagScanner, withoutEchoedTails } from "../../src/core/echoed-context-tags.ts";
import { collapseDetector } from "../../src/core/extensions/builtin/ttsr/detectors/collapse.ts";
import type { TtsrStreamSource } from "../../src/core/extensions/builtin/ttsr/types.ts";

const ANSWER = "The build is green.";

function streamedUntilCertain(text: string, chunk: number): number | undefined {
	const scanner = new EchoedTagScanner();
	for (let at = 0; at < text.length; at += chunk) if (scanner.push(text.slice(at, at + chunk))) return at + chunk;
	return undefined;
}

function cutWhenFinished(text: string): number | undefined {
	const scanner = new EchoedTagScanner();
	scanner.push(text);
	return scanner.finish("complete");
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
	const ECHO = "<environment_context/>\n(Done.)\n\nSTOP.\n<system-reminder/>\nEnd cleanly.\n(Just end.)\n";

	it.each([1, 7, 4096])("is certain after a long loop of tags and filler, in chunks of %i", (chunk) => {
		const text = `${ANSWER}\n${ECHO.repeat(100)}`;
		expect(streamedUntilCertain(text, chunk)).toBeLessThanOrEqual(Math.max(1700, chunk));
		expect(cutWhenFinished(text)).toBe(ANSWER.length + 1);
	});

	it("keeps an explanation that follows even a long loop, once the reply is complete", () => {
		const scanner = new EchoedTagScanner();
		scanner.push(`${ANSWER}\n${ECHO.repeat(100)}The model never sent its end token.`);
		expect(scanner.finish("complete")).toBeUndefined();
	});

	it.each([
		["a fenced example", "Example:\n```xml\n<system-reminder>\nx\n</system-reminder>\n```"],
		["an indented example", "Example:\n\n    <system-reminder>\n    x\n    </system-reminder>"],
		["a quoted example", "> <system-reminder>\n> </system-reminder>"],
		["an inline mention", "The engine writes `<system-reminder>` and <environment_context/> itself."],
		["other markup", "<details>\n<summary>\nx\n</summary>\n</details>"],
		[
			"a log without a fence and its explanation",
			"The log says\n\n<system-reminder>\nThe build was slow.\n</system-reminder>\n\nSo the engine warned about the build.",
		],
		["a log that ends the answer", "The log says\n\n<system-reminder>\nThe build was slow.\n</system-reminder>"],
		["a tag to copy", "Use this tag on its own line:\n<environment_context/>\nThat is all you need."],
		["a tag to copy that ends the answer", "Use this tag on its own line:\n\n<environment_context/>"],
		[
			"a list of tags and its explanation",
			"The engine has four tags\n\n<environment_context>\n<system-reminder>\n<memory_notice>\n<system-interrupt>\n\nEach wraps one kind of context.",
		],
		[
			"a tag under a bold label",
			"The self-closing form is the one you want.\n\n**Example:**\n\n<environment_context/>",
		],
		["a tag that is the whole answer", "<system-reminder>\n</system-reminder>"],
		["a tag and a note", "Put this on its own line.\n\n<environment_context/>\n\n(The end tag is optional.)"],
		["a tag and Done", "I removed this line from the template.\n<environment_context/>\nDone."],
		[
			"a list of tags that ends the answer",
			"The engine has these tags.\n\n<environment_context>\n<system-reminder>\n<memory_notice>",
		],
		["a Korean answer that ends in a tag", "엔진이 넣는 태그는 아래와 같습니다.\n\n<environment_context/>"],
		[
			"a shown loop and its explanation",
			`The broken reply looked like this\n\n${"<environment_context/>\nStop.\n\n(End.)\nSTOP.\n\n".repeat(3)}It ran to the limit.`,
		],
		["a short echo, which could as well be shown", `${ANSWER}\n${ECHO}`],
		[
			"a quoted reminder",
			"The reminder was this one.\n\n<system-reminder>\nStop now.\nEnd the turn.\n</system-reminder>\n\nThat is why it stopped.",
		],
		[
			"a list with a status for each tag",
			"Status of the tags.\n\n<environment_context/>\nDone.\n<system-reminder>\nDone.\n<memory_notice/>\nDone.",
		],
		[
			"a long log of different tags",
			`Every interrupt, oldest first.\n\n${Array.from({ length: 40 }, (_, turn) => `<system-interrupt rule="paragraph-repeat" at="turn ${turn}">\n`).join("")}\nMost came from one session.`,
		],
		["filler words in an answer", `<environment_context/>\nDone.\nStop.\nThat was what the log held.`],
	])("leaves %s alone", (_name, text) => {
		expect(streamedUntilCertain(text, 3)).toBeUndefined();
		expect(cutWhenFinished(text)).toBeUndefined();
	});

	it("cleans stored replies of the affected models for the request and keeps every message in place", () => {
		const echo = ECHO.repeat(100);
		const echoed = `${ANSWER}\n${echo}`;
		const messages = [reply(echoed), reply(echo), reply(echoed, "claude-test"), reply(ANSWER)];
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
	const card =
		'<div class="card">\n  <h3>Title</h3>\n  <p>Some text for the card</p>\n  <a href="#">More</a>\n</div>\n';

	function firstMatch(source: TtsrStreamSource, text: string) {
		return collapseDetector.checkDelta(collapseDetector.createState(), text, {
			source,
			streamKey: "s",
			generation: 0,
		});
	}

	it.each(["text", "thinking"] as const)("catches a 21-line cycle with blank lines in %s", (source) => {
		const match = firstMatch(source, `Intro\n${`${block}\n\n`.repeat(200)}`);
		expect(match?.detail).toMatchObject({ mechanism: "line-cycle", period: 21 });
		expect(match?.garbageStartOffset).toBe(`Intro\n${block}\n\n`.length);
	});

	it("catches it after a line that starts with inline code in three backticks", () => {
		expect(firstMatch("text", `\`\`\`npm ci\`\`\` installs it.\n${`${block}\n\n`.repeat(200)}`)).not.toBeNull();
	});

	it.each([
		["tool arguments", "tool", `${block}\n\n`.repeat(200)],
		["a code block", "text", `Here:\n\`\`\`\n${`${block}\n`.repeat(200)}\`\`\`\n`],
		["a code block in a quote", "text", `> \`\`\`\n${card.repeat(200).replace(/^(?=.)/gm, "> ")}> \`\`\`\n`],
		["a code block in a list", "text", `- \`\`\`html\n${card.repeat(200).replace(/^(?=.)/gm, "  ")}  \`\`\`\n`],
		["fifty equal cards without a fence", "text", card.repeat(50)],
	] as const)("leaves %s alone", (_name, source, text) => {
		expect(firstMatch(source, text)).toBeNull();
	});
});
