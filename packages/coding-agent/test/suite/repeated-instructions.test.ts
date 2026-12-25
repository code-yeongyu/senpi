import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import nestedAgentsMd from "../../src/core/extensions/builtin/nested-agents-md/index.ts";
import piRulesExtension from "../../src/core/extensions/builtin/rules/index.ts";
import { projectRepeatedText } from "../../src/core/repeated-text.ts";
import { createHarness, type Harness } from "./harness.ts";

const LINES = Array.from({ length: 30 }, (_, line) => `- Instruction ${line} of the repository guide.`);
const GUIDE = `# Guide\n\n${LINES.join("\n")}\n`;

let harness: Harness | undefined;
afterEach(() => harness?.cleanup());

async function readBothCopies(secondGuide: string) {
	const current = await createHarness({ extensionFactories: [nestedAgentsMd, piRulesExtension] });
	harness = current;
	const root = realpathSync.native(current.tempDir);
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
		return join(root, path);
	};
	for (const [copy, guide] of [
		["first", GUIDE],
		["second", secondGuide],
	]) {
		write(`${copy}/.git/HEAD`, "ref: refs/heads/main\n");
		write(`${copy}/AGENTS.md`, guide);
		write(`${copy}/src/a.ts`, "export {};\n");
	}
	let received: Message[] = [];
	current.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: join(root, "first/src/a.ts") })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("read", { path: join(root, "second/src/a.ts") })], { stopReason: "toolUse" }),
		(context) => {
			received = context.messages;
			return fauxAssistantMessage("done");
		},
	]);
	await current.session.prompt("read both");
	// The Claude subscription lane projects the messages it receives like this.
	const sent = projectRepeatedText(received);
	const texts = sent.map(({ content }) =>
		typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join(""),
	);
	return { root, results: texts.filter((_, index) => sent[index]?.role === "toolResult") };
}

function count(texts: readonly string[], line: string): number {
	return texts.join("\n").split(line).length - 1;
}

describe("instruction files read again", () => {
	it("are sent once for two working copies, and the second still says where its copy is", async () => {
		const { root, results } = await readBothCopies(GUIDE);

		expect(results).toHaveLength(2);
		for (const line of LINES) expect(count(results.slice(0, 1), line)).toBe(1);
		expect(count(results.slice(1), LINES[0])).toBe(0);
		expect(results[1]).toContain(`Instructions from: ${join(root, "second/AGENTS.md")}`);
		expect(results[1]).toContain(`Same text as shown above for ${join(root, "first/AGENTS.md")}`);
	});

	it("are sent whole when one line differs", async () => {
		const { results } = await readBothCopies(GUIDE.replace(LINES[29], "- A line only the second copy has."));

		expect(count(results.slice(1), LINES[0])).toBe(1);
		expect(count(results.slice(1), "- A line only the second copy has.")).toBe(1);
	});
});
