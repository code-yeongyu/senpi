import { fauxAssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentSessionEvent, AgentSessionEventListener } from "../../../src/core/agent-session.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { createRpcStdoutSink } from "../../../src/modes/rpc/rpc-stdout-sink.ts";
import { scriptedSession } from "../structured-lane-support.ts";

// Drive a burst at the session boundary without a provider or agent tick draining between records.
async function classicStdout() {
	const session = await scriptedSession([]);
	const listeners = new Set<AgentSessionEventListener>();
	const source = vi.spyOn(session.harness.session, "subscribe").mockImplementation((listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	});
	const scheduled: Array<() => void> = [];
	const writes: string[] = [];
	const order: ("write" | "drain" | number)[] = [];
	const sink = createRpcStdoutSink({
		write(chunk) {
			writes.push(chunk);
			order.push("write");
		},
		async waitForBackpressure() {
			order.push("drain");
		},
		shutdown: (code) => order.push(code),
	});
	const handler = createRpcConnectionHandler(session.runtime, sink, {
		disposeRuntime: false,
		eventFlushScheduler: (flush) => scheduled.push(flush),
	});
	onTestFinished(async () => {
		try {
			await handler.dispose();
		} finally {
			source.mockRestore();
			await session.close();
		}
	});
	await handler.ready;
	for (const flush of scheduled.splice(0)) flush();
	writes.length = 0;
	order.length = 0;
	return {
		handler,
		writes,
		order,
		scheduled,
		emit(event: AgentSessionEvent) {
			for (const listener of listeners) listener(event);
		},
	};
}

// senpi#9231: a compact wire alone doesn't prove we stopped encoding and reparsing the two growing snapshots.
it("serializes only the compact bytes of each classic assistant delta at enqueue", async () => {
	const host = await classicStdout();
	const message = fauxAssistantMessage([]);
	message.usage = { ...message.usage };
	const call: ToolCall = { type: "toolCall", id: "call", name: "probe", arguments: {} };
	const text = { type: "text" as const, text: "" };
	const thinking = { type: "thinking" as const, thinking: "" };
	message.content.push(text, thinking, call);
	const expected: string[] = [];
	const encode = JSON.stringify;
	let serializations = 0;
	let serializedBytes = 0;
	let parsedBytes = 0;
	const serialize = vi.spyOn(JSON, "stringify");
	const parse = vi.spyOn(JSON, "parse");
	try {
		for (const [contentIndex, type] of (["text_delta", "thinking_delta", "toolcall_delta"] as const).entries()) {
			for (let i = 0; i < 64; i++) {
				const delta = `${i}\n\u2028\u2029한`;
				if (type === "text_delta") text.text += delta;
				else if (type === "thinking_delta") thinking.thinking += delta;
				else call.arguments.code = text.text + i;
				message.usage.output++;
				const event = { type, contentIndex, delta };
				const resolvedToolName = type === "toolcall_delta" ? "probe" : undefined;
				expected.push(
					encode({ type: "message_update", usage: message.usage, assistantMessageEvent: event, resolvedToolName }),
				);
				host.emit({
					type: "message_update",
					message,
					assistantMessageEvent: { ...event, partial: message },
					resolvedToolName,
				});
			}
		}
		message.usage.output++;
		host.scheduled[0]?.();
		serializations = serialize.mock.calls.length;
		for (const result of serialize.mock.results) {
			if (result.type === "return" && typeof result.value === "string") {
				serializedBytes += Buffer.byteLength(result.value);
			}
		}
		for (const [line] of parse.mock.calls) parsedBytes += Buffer.byteLength(line);
	} finally {
		parse.mockRestore();
		serialize.mockRestore();
	}
	expect(host.scheduled).toHaveLength(1);
	expect(host.writes).toEqual([`${expected.join("\n")}\n`]);
	expect({ serializations, serializedBytes, parsedBytes }).toEqual({
		serializations: expected.length,
		serializedBytes: Buffer.byteLength(expected.join("")),
		parsedBytes: 0,
	});
});

it("flushes a mixed burst before a reply and drain, then shuts down only after the error reached stdout", async () => {
	const host = await classicStdout();
	const message = fauxAssistantMessage([{ type: "toolCall", id: "call", name: "ns_probe", arguments: {} }]);
	const update = { type: "message_update" as const, message };
	const start = { type: "toolcall_start" as const, contentIndex: 0, partial: message };
	host.emit({ ...update, assistantMessageEvent: start, resolvedToolName: "probe" });
	const delta = { type: "toolcall_delta" as const, contentIndex: 0, delta: "{}" };
	host.emit({ ...update, assistantMessageEvent: { ...delta, partial: message } });
	message.content.length = 0;
	host.emit({ ...update, assistantMessageEvent: start });
	host.emit({ type: "agent_idle" });
	await Promise.resolve();
	expect(host.order).toEqual([]);
	await host.handler.handleInputLine("{");
	for (const stale of host.scheduled) stale();
	expect(host.order).toEqual(["write", "write", "drain", 1]);
	const compact = { type: "message_update", usage: message.usage };
	const records = host.writes[0]
		.split("\n")
		.slice(0, -1)
		.map((line) => JSON.parse(line));
	expect(records).toEqual([
		{
			...compact,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call", toolName: "ns_probe" },
			resolvedToolName: "probe",
		},
		{ ...compact, assistantMessageEvent: delta },
		expect.objectContaining({
			type: "response",
			command: "prompt",
			success: false,
			errorCode: "invalid_stream_event",
		}),
		{ type: "agent_idle" },
	]);
	expect(JSON.parse(host.writes[1])).toMatchObject({ type: "response", command: "parse", success: false });
});
