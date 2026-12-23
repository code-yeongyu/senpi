import { expect, it } from "vitest";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import type { RecordQueue } from "../../../src/modes/rpc/session-record-accounting.ts";

// Count actual lane visits instead of timing a busy CI runner. One linear sweep would be fine.
class LaneRegistry extends Map<string, RecordQueue> {
	visits = 0;

	override *[Symbol.iterator](): MapIterator<[string, RecordQueue]> {
		for (const entry of super.entries()) {
			this.visits++;
			yield entry;
		}
	}
}

class MeasuredWriter extends SessionEventWriter {
	override readonly queues = new LaneRegistry();
}

// #8916
it("drains a wide burst in linear work and requeues an in-flight lane behind its peers", async () => {
	const firstWrite = Promise.withResolvers<void>();
	const output: string[] = [];
	const writer = new MeasuredWriter(
		(line) => output.push(line),
		() => firstWrite.promise,
	);
	const sessions = Array.from({ length: 128 }, (_, index) => `s${index}`);
	for (const session of sessions) writer.enqueue(session, { type: "turn_start" });
	const drain = writer.flush();
	writer.enqueue("s0", { type: "turn_end" });
	firstWrite.resolve();
	await drain;

	expect(output.map((line) => JSON.parse(line))).toEqual([
		...sessions.map((sessionId) => ({ type: "turn_start", sessionId })),
		{ type: "turn_end", sessionId: "s0" },
	]);
	expect(writer.bufferedRecordCount).toBe(0);
	expect(writer.bufferedByteLength).toBe(0);
	expect(writer.queues.size).toBe(0);
	expect(writer.queues.visits).toBeLessThanOrEqual(sessions.length);
});
