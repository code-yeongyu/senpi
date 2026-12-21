import { serializeJsonLine } from "./jsonl.ts";

type RawWriter = (chunk: string) => void;
type FlushScheduler = (flush: () => void) => void;

export type RpcEventOutputBuffer = {
	readonly enqueueEvent: (event: object) => void;
	readonly writeImmediate: (value: object) => void;
	readonly flushEvents: () => void;
};

export function createRpcEventOutputBuffer(writeRaw: RawWriter, scheduleFlush?: FlushScheduler): RpcEventOutputBuffer {
	return createRpcEventBatchBuffer(writeRaw, serializeJsonLine, (lines) => writeRaw(lines.join("")), scheduleFlush);
}

/** Snapshot synchronously: the provider can advance its shared partial before the batch flushes. */
export function createRpcEventBatchBuffer<Line>(
	writeRaw: RawWriter,
	snapshotEvent: (event: object) => Line,
	writeBatch: (lines: readonly Line[]) => void,
	scheduleFlush: FlushScheduler = queueMicrotask,
): RpcEventOutputBuffer {
	let pendingEventLines: Line[] = [];
	let flushScheduled = false;

	const flushEvents = (): void => {
		flushScheduled = false;
		if (pendingEventLines.length === 0) return;
		writeBatch(pendingEventLines);
		pendingEventLines = [];
	};

	return {
		enqueueEvent(event) {
			pendingEventLines.push(snapshotEvent(event));
			if (flushScheduled) return;
			flushScheduled = true;
			scheduleFlush(flushEvents);
		},
		writeImmediate(value) {
			flushEvents();
			writeRaw(serializeJsonLine(value));
		},
		flushEvents,
	};
}
