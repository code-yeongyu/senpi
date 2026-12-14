import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { wrapStreamWithModelRecovery } from "../../src/tool-call-middleware/index.ts";
import type { Api, Model, Tool } from "../../src/types.ts";
import { claudeModel } from "./capture-terminal-fixtures.ts";
import {
	collectEvents,
	createAssistantMessage,
	NativeStreamHarness,
	textFrom,
} from "./invoke-recovery-stream-fixtures.ts";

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
	options: { target?: Model<Api>; reason?: "length" | "stop"; native?: boolean; declared?: Tool[] } = {},
) {
	const source = new NativeStreamHarness();
	const stream = wrapStreamWithModelRecovery(source.inner, options.target ?? model, options.declared ?? tools);
	source.start();
	const index = source.startText();
	for (const char of text) source.textDelta(index, char);
	source.endText(index);
	if (options.native) {
		const call = { type: "toolCall" as const, name: "read", id: "native", arguments: { path: "native" } };
		source.endNative(source.startNative(call), call);
	}
	source.finish(options.reason ?? (options.native ? "toolUse" : "stop"));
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
		"~~~text\n" + read,
		"~~~text\n~~~`\n" + read,
		"```text\n```   `\n" + read,
		"~~~text\n~~~`\n\n" + read,
		"```text\n```   `\n\n" + read,
		"```text\n" + read + "\n~~~\n" + read,
		"~~~text\n" + read + "\n```\n" + read,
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

// #8669: the destination need not be the adapter that once wrote the header.
describe("copied calls on a different provider", () => {
	const responses: Model<"openai-responses"> = { ...model, api: "openai-responses", id: "gpt-5", compat: undefined };

	it("keeps the native stream for a fresh turn or a model switch without tool history", () => {
		const text = createAssistantMessage([{ type: "text", text: "ordinary answer" }]);
		const same = {
			...createAssistantMessage([{ type: "toolCall", name: "read", id: "same", arguments: { path: "x" } }]),
			provider: responses.provider,
			api: responses.api,
			model: responses.id,
		};
		for (const history of [[], [text], [same]]) {
			const { inner } = new NativeStreamHarness();
			expect(wrapStreamWithModelRecovery(inner, responses, tools, history)).toBe(inner);
		}
	});

	it("honors an SDK end(result) without synthesizing a transport failure after a switch", async () => {
		const previous = createAssistantMessage([
			{ type: "toolCall", id: "old", name: "read", arguments: { path: "x" } },
		]);
		const { inner } = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(inner, responses, tools, [previous]);
		expect(stream).not.toBe(inner);
		const answer = createAssistantMessage([{ type: "text", text: "completed" }]);
		inner.end(answer);
		expect(await stream.result()).toEqual(answer);
		expect(await collectEvents(stream)).toEqual([]);
	});

	it("rejects an SDK end(toolUse) when a native call started but never ended", async () => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, claudeModel, tools);
		const call = { type: "toolCall" as const, name: "read", id: "unfinished", arguments: { path: "one" } };
		source.start();
		source.startNative(call);
		source.inner.end(createAssistantMessage([call], "toolUse"));

		const events = await collectEvents(stream);
		expect((await stream.result()).stopReason).toBe("error");
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "error" });
	});

	it.each(["length", "error"] as const)("does not turn a native %s into an execution", async (reason) => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, responses, tools);
		const call = { type: "toolCall" as const, name: "read", id: "native", arguments: { path: "partial" } };
		source.start();
		source.endNative(source.startNative(call), call);
		if (reason === "length") source.finish(reason);
		else source.inner.push({ type: "error", reason, error: { ...source.partial, stopReason: reason } });
		expect((await collectEvents(stream)).at(-1)).toMatchObject({ reason });
		expect((await stream.result()).stopReason).toBe(reason);
	});

	it.each([true, false])("requires all survivors to close even if the error omits the last: %s", async (omit) => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, claudeModel, tools);
		source.start();
		source.partial.content.push({
			type: "providerNative",
			subtype: "fallback",
			raw: { type: "fallback", from: { model: "old" }, to: { model: "new" } },
		});
		const call = { type: "toolCall" as const, name: "read", id: "closed", arguments: { path: "one" } };
		source.endNative(source.startNative(call), call);
		source.startNative({ ...call, id: "unclosed" });
		const content = omit ? source.partial.content.slice(0, -1) : source.partial.content;
		source.inner.push({ type: "error", reason: "error", error: { ...source.partial, content, stopReason: "error" } });
		const terminal = (await collectEvents(stream)).at(-1);
		expect(terminal).toMatchObject({ type: "error", reason: "error" });
		expect((await stream.result()).stopReason).toBe("error");
	});

	it("does not double execute a suffix when the provider reports stop after a native call", async () => {
		const { calls } = await run(read, { target: responses, native: true, reason: "stop" });
		expect(calls).toMatchObject([{ id: "native" }]);
	});

	it("keeps only the native call when it first appears in the stop snapshot", async () => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, responses, tools);
		source.start();
		const index = source.startText();
		source.textDelta(index, read);
		source.endText(index);
		const native = { type: "toolCall" as const, name: "read", id: "native", arguments: { path: "one" } };
		source.partial.content.push(native);
		source.finish("stop");

		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content.filter((block) => block.type === "toolCall")).toEqual([native]);
	});

	it("keeps opted-out, externally executed and ambiguous calls literal", async () => {
		for (const target of [
			{ ...responses, recoverTextToolCalls: false },
			{ ...responses, api: "cursor-agent" },
		]) {
			const { calls, message } = await run(read, { target });
			expect(calls).toEqual([]);
			expect(textFrom(message)).toBe(read);
		}
		expect((await run(read, { target: responses, declared: [...tools, ...tools] })).calls).toEqual([]);
	});

	it.each(["", "ans"])("keeps text supplied only at text_end after prefix %j", async (prefix) => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, responses, tools);
		source.start();
		const index = source.startText();
		if (prefix) source.textDelta(index, prefix);
		source.partial.content[index] = { type: "text", text: "answer", textSignature: "final-id" };
		source.endText(index);
		source.finish("stop");
		const events = await collectEvents(stream);
		expect(events.flatMap((e) => (e.type === "text_delta" ? [e.delta] : [])).join("")).toBe("answer");
		expect((await stream.result()).content).toEqual([{ type: "text", text: "answer", textSignature: "final-id" }]);
	});

	it.each([
		["anthropic-messages", "claude-fable-5"],
		["openai-responses", "gpt-5"],
		["openai-completions", "gpt-5"],
		["openai-codex-responses", "gpt-5-codex"],
		["google-interactions", "gemini-4-neon"],
		["openai-completions", "kimi-k3"],
	])("withholds a split candidate and emits one executable call on %s (%s)", async (api, id) => {
		const target = { ...model, api, id };
		const { events, calls, message } = await run(prefix + read, { target });
		expect(message.stopReason).toBe("toolUse");
		expect(calls).toMatchObject([{ name: "read", arguments: { path: "a}b" } }]);
		expect(events.flatMap((e) => (e.type === "text_delta" ? [e.delta] : [])).join("")).toBe(prefix);
		expect(events.filter((e) => e.type === "toolcall_end")).toHaveLength(1);
		expect((await run(read, { target, native: true })).calls).toMatchObject([{ id: "native" }]);
		expect((await run(read, { target, reason: "length" })).calls).toEqual([]);
		expect((await run("```\n" + read + "\n```", { target })).calls).toEqual([]);
	});

	it("commits a batch only if every call validates and the historical IDs are distinct", async () => {
		const second = read.replace("toolu_example", "toolu_second").replace("a}b", "second");
		const { message, calls } = await run(read + "\n\n" + second);
		expect(calls.map((call) => call.arguments.path)).toEqual(["a}b", "second"]);
		expect(new Set(calls.map((call) => call.id)).size).toBe(2);
		expect(textFrom(message)).toBe("");
		expect((await run(read + "\n" + second.replace("path", "wrong"))).calls).toEqual([]);
	});

	it("recovers a call on the first line outside a closed fence", async () => {
		const example = "~~~text\n" + read + "\n~~~\n";
		const result = await run(example + read);
		expect(textFrom(result.message)).toBe(example);
		expect(result.calls).toHaveLength(1);
	});

	it("cannot promote a valid tail after the batch exceeded its bound", async () => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, claudeModel, tools);
		const text = read.replace("a}b", "x".repeat(65536)) + "\n" + read;
		source.start();
		const index = source.startText();
		source.textDelta(index, text);
		source.endText(index);
		source.finish("stop");
		const message = await stream.result();
		expect(message.stopReason).toBe("stop");
		expect(textFrom(message)).toBe(text);
	});

	it("keeps the source's pending local work visible to the idle watchdog", async () => {
		const source = new NativeStreamHarness();
		const stream = wrapStreamWithModelRecovery(source.inner, responses, tools);
		const work = source.inner.trackLocalWork(Promise.resolve());
		expect(stream.hasPendingLocalWork()).toBe(true);
		await work;
		expect(stream.hasPendingLocalWork()).toBe(false);
		source.start();
		source.finish("stop");
		await stream.result();
	});
});
