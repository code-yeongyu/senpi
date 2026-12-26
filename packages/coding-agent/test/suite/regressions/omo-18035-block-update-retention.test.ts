import { expect, it } from "vitest";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { usage } from "./4272-legacy-view-support.ts";

// oh-my-openagent#18035: a model streamed over a thousand thinking blocks with no text but a long signature each. Every
// update that opens or closes a block carries the whole message, and all of them were kept until the message ended, for
// late peers and in a slow peer's queue, so the host grew with the square of the blocks to 28 GB. As for deltas
// (senpi#4239), only the newest update keeps the whole message.

const BLOCKS = 400;
const SIGNATURE = "s".repeat(1000);
const block = () => ({ type: "thinking", thinking: "", thinkingSignature: SIGNATURE });
const message = (content: object[]) => ({
	role: "assistant",
	content,
	api: "faux",
	provider: "faux",
	model: "fixture",
	timestamp: 1,
	stopReason: "stop",
	usage,
});
const update = (event: object, content: object[]) => ({
	type: "message_update",
	message: message(content),
	assistantMessageEvent: { ...event, partial: message(content) },
});

type Line = {
	type: string;
	message?: { content: object[] } | null;
	assistantMessageEvent?: {
		type: string;
		contentIndex: number;
		content?: string;
		partial?: { content: object[] } | null;
	};
};

function peer(writer: SessionEventWriter, id: string) {
	const lines: string[] = [];
	const gate = Promise.withResolvers<void>();
	writer.registerConnection(id, {
		writeRaw: (chunk) => void lines.push(...chunk.split("\n").filter((line) => line !== "")),
		waitForBackpressure: () => gate.promise,
	});
	return { lines, release: gate.resolve, parsed: () => lines.map((line) => JSON.parse(line) as Line) };
}

function streamBlocks(writer: SessionEventWriter): void {
	writer.enqueue("s", { type: "message_start", message: message([]) });
	const content: object[] = [];
	for (let contentIndex = 0; contentIndex < BLOCKS; contentIndex++) {
		writer.enqueue(
			"s",
			update({ type: "thinking_start", contentIndex }, [...content, { type: "thinking", thinking: "" }]),
		);
		content.push(block());
		writer.enqueue("s", update({ type: "thinking_end", contentIndex, content: "" }, content));
	}
}

function expectLinear(lines: string[], records: Line[]): void {
	const updates = records.filter((record) => record.type === "message_update");
	expect(
		updates.map((record) => [record.assistantMessageEvent?.type, record.assistantMessageEvent?.contentIndex]),
	).toEqual(
		Array.from({ length: BLOCKS }, (_, index) => [
			["thinking_start", index],
			["thinking_end", index],
		]).flat(),
	);
	expect(updates.at(-1)?.message?.content).toHaveLength(BLOCKS);
	expect(updates.at(-1)?.assistantMessageEvent?.partial?.content).toHaveLength(BLOCKS);
	// One whole message twice (message and partial), one small record per event, and what was in flight at the start.
	const bytes = lines.reduce((total, line) => total + Buffer.byteLength(line), 0);
	expect(bytes).toBeLessThan(BLOCKS * (2 * SIGNATURE.length + 2 * 1024));
}

it("replays a message of many blocks to a late peer with every event and one whole message", async () => {
	const writer = new SessionEventWriter(() => {});
	const reader = peer(writer, "reader");
	reader.release();
	writer.attachConnectionToSession("reader", "s");
	streamBlocks(writer);

	const late = peer(writer, "late");
	writer.attachConnectionToSession("late", "s");
	late.release();
	await writer.flush();

	expectLinear(late.lines, late.parsed());
	for (const id of ["reader", "late"]) writer.unregisterConnection(id);
});

it("queues a message of many blocks for a slow peer with every event and one whole message", async () => {
	const writer = new SessionEventWriter(() => {});
	const slow = peer(writer, "slow");
	writer.attachConnectionToSession("slow", "s");
	streamBlocks(writer);
	slow.release();
	await writer.flush();

	expectLinear(slow.lines, slow.parsed());
	writer.unregisterConnection("slow");
});

it("keeps the start of a tool call whole, because only its partial names the call", async () => {
	const writer = new SessionEventWriter(() => {});
	const call = { type: "toolCall", id: "call_1", name: "read", arguments: {} };
	writer.enqueue("s", { type: "message_start", message: message([]) });
	writer.enqueue("s", update({ type: "toolcall_start", contentIndex: 0 }, [call]));
	writer.enqueue("s", update({ type: "toolcall_end", contentIndex: 0, toolCall: call }, [call]));
	writer.enqueue("s", update({ type: "thinking_start", contentIndex: 1 }, [call, { type: "thinking", thinking: "" }]));

	const late = peer(writer, "late");
	writer.attachConnectionToSession("late", "s");
	late.release();
	await writer.flush();

	const [started, ended] = late.parsed().filter((record) => record.type === "message_update");
	expect(started?.assistantMessageEvent?.partial?.content[0]).toMatchObject({ id: "call_1", name: "read" });
	expect(ended?.assistantMessageEvent).toMatchObject({ type: "toolcall_end", toolCall: call, partial: null });
	writer.unregisterConnection("late");
});
