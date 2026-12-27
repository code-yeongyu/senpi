import { afterEach, expect, it, vi } from "vitest";
import { MEDIA_PLACEHOLDERS_CAPABILITY } from "../../../src/modes/rpc/custom-capability.ts";
import { withoutRepeatedMessage } from "../../../src/modes/rpc/session-event-writer-compaction.ts";
import { serializeJsonLine } from "../../../src/modes/rpc/jsonl.ts";
import { SessionEventFanout } from "../../../src/modes/rpc/session-event-fanout.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { usage } from "./4272-legacy-view-support.ts";

// The legacy replay store is what a client attaching in the middle of an answer reads (RULING-25 Q5).
// It keeps the writer's normalized record and builds its JSON line only when a cursor or resync read asks
// for it, so a terminal with no attached client does no serialization work per streamed chunk.
// Nothing a late client receives may change: every test here compares whole replay bytes.

type TextBlock = { type: "text"; text: string };
type AssistantMessage = {
	role: "assistant";
	content: TextBlock[];
	api: string;
	provider: string;
	model: string;
	timestamp: number;
	stopReason: string;
	usage: typeof usage;
};

const message = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "faux",
	provider: "faux",
	model: "fixture",
	timestamp: 1,
	stopReason: "stop",
	usage,
});

const DELTA = "x".repeat(16);
const updateAt = (index: number) => ({
	type: "message_update",
	message: message(DELTA.repeat(index)),
	assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: DELTA, partial: message(DELTA.repeat(index)) },
});

/** The never-attached connection a terminal control endpoint registers (ControlAttachments). */
function keepOffStdio(writer: SessionEventWriter): void {
	writer.registerConnection("tui-null", { writeRaw: () => {}, waitForBackpressure: async () => {} });
}

function peer(writer: SessionEventWriter, id: string, capabilities: readonly string[] = []): string[] {
	const lines: string[] = [];
	writer.registerConnection(id, {
		writeRaw: (chunk) => void lines.push(chunk),
		waitForBackpressure: async () => {},
	});
	if (capabilities.length > 0) writer.setConnectionCapabilities(id, capabilities);
	return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fanout the writer owns, reached through its private field. */
function fanoutOf(writer: SessionEventWriter): SessionEventFanout {
	const fanout: unknown = Reflect.get(writer, "fanout");
	if (!(fanout instanceof SessionEventFanout)) throw new Error("expected the writer to own a SessionEventFanout");
	return fanout;
}

function replayRecord(line: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(line);
	if (!isRecord(parsed)) throw new Error(`expected a replay line object, got ${typeof parsed}`);
	return parsed;
}

function streamingEventType(record: Record<string, unknown>): string | undefined {
	const event = record.assistantMessageEvent;
	return isRecord(event) && typeof event.type === "string" ? event.type : undefined;
}

function firstTextBlock(value: unknown): string | undefined {
	if (!isRecord(value) || !Array.isArray(value.content)) return undefined;
	const block: unknown = value.content[0];
	return isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("a streaming answer with no client attached keeps the cumulative line unbuilt until a late peer reads it", async () => {
	const writer = new SessionEventWriter(() => {});
	keepOffStdio(writer);
	writer.enqueue("s", { type: "message_start", message: message("") });
	writer.enqueue("s", {
		type: "message_update",
		message: message(""),
		assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: message("") },
	});
	for (let index = 1; index <= 40; index++) writer.enqueue("s", updateAt(index));

	const fanout = fanoutOf(writer);
	const retained = fanout.replay["sessionSnapshots"].get("s");
	const newest = retained?.at(-1);
	expect(newest?.kind, "the newest snapshot is a retained record").toBe("record");
	expect(newest?.kind === "record" ? newest.text : undefined).toBeUndefined();
	expect(retained?.at(1)?.kind, "the older delta shrank to its delta-only line").toBe("line");

	const late = peer(writer, "late");
	writer.attachConnectionToSession("late", "s");
	await writer.flush();
	const deltas = late.map(replayRecord).filter((record) => streamingEventType(record) === "text_delta");
	expect(deltas).toHaveLength(40);
	expect(JSON.stringify(deltas.at(-1)?.message)).toBe(JSON.stringify(updateAt(40).message));
	expect(newest?.kind === "record" ? newest.text : undefined).toBe(
		serializeJsonLine({ ...withoutRepeatedMessage(updateAt(40)), sessionId: "s" }),
	);
	writer.unregisterConnection("late");
});

it("a line built on a late read keeps the record the producer emitted, not a later mutation", async () => {
	const writer = new SessionEventWriter(() => {});
	keepOffStdio(writer);
	const partial = message("");
	const event: {
		type: string;
		message: AssistantMessage;
		assistantMessageEvent: { type: string; contentIndex: number; partial: AssistantMessage };
	} = {
		type: "message_update",
		message: partial,
		assistantMessageEvent: { type: "text_start", contentIndex: 0, partial },
	};
	const expected = serializeJsonLine({ ...withoutRepeatedMessage(event), sessionId: "s" });
	writer.enqueue("s", event);
	// The producer mutates its own partial object after emitting the record.
	for (const block of partial.content) block.text = "MUTATED";
	event.assistantMessageEvent.type = "text_end";

	const fanout = fanoutOf(writer);
	const latest: unknown = fanout.replay.latestMessage("s");
	expect(firstTextBlock(latest)).toBe("");

	const late = peer(writer, "late");
	writer.attachConnectionToSession("late", "s");
	await writer.flush();
	expect(late).toEqual([expected]);
	writer.unregisterConnection("late");
});

it("a late peer receives the same bytes with and without media placeholders", async () => {
	vi.useFakeTimers({ now: 1_000 });
	const writer = new SessionEventWriter(() => {});
	keepOffStdio(writer);
	const lifecycle = { type: "session_lifecycle", lifecycle: { state: "running" } };
	const textStart = {
		type: "message_update",
		message: message(""),
		assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: message("") },
	};
	const deltaA = {
		type: "message_update",
		message: message("a"),
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a", partial: message("a") },
	};
	const deltaAB = {
		type: "message_update",
		message: message("ab"),
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "b", partial: message("ab") },
	};
	const toolEnd = {
		type: "tool_execution_end",
		toolCallId: "c1",
		toolName: "read",
		result: {
			role: "toolResult",
			toolCallId: "c1",
			content: [
				{ type: "text", text: "ok" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 1,
		},
	};
	const question = {
		type: "extension_ui_request",
		id: "q1",
		method: "question",
		questions: [],
		deadlineAtMs: 6_000,
	};
	writer.enqueue("s", lifecycle);
	writer.enqueue("s", { type: "message_start", message: message("") });
	writer.enqueue("s", textStart);
	writer.enqueue("s", deltaA);
	writer.enqueue("s", deltaAB);
	writer.enqueue("s", toolEnd);
	writer.enqueue("s", question);

	const plain = peer(writer, "plain");
	const placeholders = peer(writer, "placeholders", [MEDIA_PLACEHOLDERS_CAPABILITY]);
	writer.attachConnectionToSession("plain", "s");
	writer.attachConnectionToSession("placeholders", "s");
	await writer.flush();

	const imageRef = {
		type: "image_ref",
		mimeType: "image/png",
		byteLength: 5,
		ref: { toolCallId: "c1", contentIndex: 1 },
	};
	const expectedPlain = [
		serializeJsonLine({
			type: "session_lifecycle",
			lifecycle: { state: "running", observedAt: "1970-01-01T00:00:01.000Z" },
			sessionId: "s",
		}),
		serializeJsonLine({
			type: "message_update",
			message: null,
			assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: null },
			sessionId: "s",
		}),
		serializeJsonLine({
			type: "message_update",
			message: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a", partial: null },
			sessionId: "s",
		}),
		serializeJsonLine({ ...withoutRepeatedMessage(deltaAB), sessionId: "s" }),
		serializeJsonLine({ ...toolEnd, sessionId: "s" }),
		serializeJsonLine({ ...question, sessionId: "s", remainingMs: 5_000 }),
	];
	const expectedPlaceholders = [
		expectedPlain[0],
		expectedPlain[1],
		expectedPlain[2],
		expectedPlain[3],
		serializeJsonLine({
			...toolEnd,
			result: { ...toolEnd.result, content: [{ type: "text", text: "ok" }, imageRef] },
			sessionId: "s",
		}),
		expectedPlain[5],
	];
	expect(plain).toEqual(expectedPlain);
	expect(placeholders).toEqual(expectedPlaceholders);
	writer.unregisterConnection("plain");
	writer.unregisterConnection("placeholders");
});

it("a 5,000-chunk answer retains delta-only lines and one cumulative snapshot", async () => {
	const writer = new SessionEventWriter(() => {});
	keepOffStdio(writer);
	writer.enqueue("s", { type: "message_start", message: message("") });
	writer.enqueue("s", {
		type: "message_update",
		message: message(""),
		assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: message("") },
	});
	for (let index = 1; index <= 5000; index++) writer.enqueue("s", updateAt(index));
	const late = peer(writer, "late");
	writer.attachConnectionToSession("late", "s");
	await writer.flush();
	const records = late.map(replayRecord);
	const deltas = records.filter((record) => streamingEventType(record) === "text_delta");
	expect(deltas).toHaveLength(5000);
	expect(deltas.filter((record) => record.message != null)).toHaveLength(1);
	expect(JSON.stringify(deltas.at(-1)?.message)).toBe(JSON.stringify(updateAt(5000).message));
	const bytes = late.reduce((total, line) => total + Buffer.byteLength(line), 0);
	expect(bytes).toBeLessThan(5000 * 1024);
	writer.unregisterConnection("late");
});
