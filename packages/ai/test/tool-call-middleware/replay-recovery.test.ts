import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { wrapStreamWithModelRecovery } from "../../src/tool-call-middleware/index.ts";
import type { Model, Tool } from "../../src/types.ts";
import { claudeModel } from "./capture-terminal-fixtures.ts";
import { collectEvents, NativeStreamHarness, textFrom } from "./invoke-recovery-stream-fixtures.ts";

const model: Model<"google-generative-ai" | "google-vertex"> = {
	...claudeModel,
	api: "google-generative-ai",
	provider: "google",
	id: "gemini-4-neon",
};
const tools: Tool[] = [
	{ name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) },
	{
		name: "todo",
		description: "Plan",
		parameters: Type.Object({
			op: Type.Literal("init"),
			list: Type.Array(Type.Object({ phase: Type.String(), items: Type.Array(Type.String()) })),
		}),
	},
];
const prefix = "I will check the file.\n\n";
const read = '[Tool Call: read (id: toolu_example)]\nArguments: {\n  "path": "a}b",\n  "offset": 1,\n  "limit": 5\n}';

async function run(
	text: string,
	options: { target?: typeof model; reason?: "length" | "stop"; native?: boolean } = {},
) {
	const source = new NativeStreamHarness();
	const stream = wrapStreamWithModelRecovery(source.inner, options.target ?? model, tools);
	source.start();
	const index = source.startText();
	for (const char of text) source.textDelta(index, char);
	source.endText(index);
	if (options.native) {
		const call = { type: "toolCall" as const, name: "read", id: "native", arguments: { path: "native" } };
		source.endNative(source.startNative(call), call);
	}
	source.finish(options.native ? "toolUse" : (options.reason ?? "stop"));
	const events = await collectEvents(stream);
	const message = await stream.result();
	return { events, message, calls: message.content.filter((block) => block.type === "toolCall") };
}

describe("replay recovery after switching models (#8575)", () => {
	it.each([
		[model.api, prefix + read, "read", { path: "a}b", offset: 1, limit: 5 }],
		[
			"google-vertex",
			prefix +
				'[Tool Call: todo (id: toolu_example)]\nArguments: {\n  "op": "init",\n  "list": [{"phase":"check","items":["one","two"]}]\n}',
			"todo",
			{ op: "init", list: [{ phase: "check", items: ["one", "two"] }] },
		],
	] as const)("recovers only the suffix across arbitrary deltas on %s", async (api, text, name, args) => {
		const { events, message, calls } = await run(text, { target: { ...model, api } });
		expect(message.stopReason).toBe("toolUse");
		expect(textFrom(message)).toBe(prefix);
		expect(
			events
				.filter((e) => e.type === "text_delta")
				.map((e) => e.delta)
				.join(""),
		).toBe(prefix);
		expect(calls).toMatchObject([{ name, arguments: args }]);
		expect(calls[0]?.id).not.toBe("toolu_example");
		expect(events.filter((e) => e.type.startsWith("toolcall_")).map((e) => e.type)).toEqual([
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
		]);
		expect(events.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });
	});

	it("recovers a standalone call", async () => {
		const first = await run(read);
		expect(first.calls).toHaveLength(1);
		expect((await run(read)).calls[0]?.id).not.toBe(first.calls[0]?.id);
	});

	it("allows backticks in JSON strings and CRLF delimiters", async () => {
		const result = await run(read.replace("a}b", "a`b").replaceAll("\n", "\r\n"));
		expect(result.calls).toMatchObject([{ arguments: { path: "a`b" } }]);
	});

	it.each([
		"```text\n" + read + "\n```",
		"`" + read + "`",
		"> " + read,
		read + "\nExplanation",
		read.slice(0, -1),
		read.replace("read", "missing"),
		read.replace("path", "wrong"),
		read.split("{")[0] + "[]",
		read + "\n" + read,
	])("keeps examples and invalid calls literal (%#)", async (text) => {
		const { calls, message } = await run(text);
		expect(calls).toEqual([]);
		expect(textFrom(message)).toBe(text);
	});

	it("does not promote a length stop, an opt-out, or a duplicate beside a native call", async () => {
		expect((await run(read, { reason: "length" })).calls).toEqual([]);
		expect((await run(read, { target: { ...model, id: "gemini-2.5-pro" } })).calls).toEqual([]);
		expect((await run(read, { target: { ...model, recoverTextToolCalls: false } })).calls).toEqual([]);
		expect((await run(read, { native: true })).calls).toMatchObject([{ id: "native" }]);
	});
});
