import type { AgentSessionEvent } from "../../core/agent-session.ts";
import { toJsonEvent } from "../json-event.ts";
import type { RpcConnectionSink } from "./connection-handler.ts";
import { createRpcEventBatchBuffer } from "./event-output-buffer.ts";
import { serializeJsonLine } from "./jsonl.ts";

export interface RpcStdoutIo {
	write(chunk: string): void;
	waitForBackpressure(): Promise<void>;
	/** Ends the host; called once a stream event cannot be serialized. */
	shutdown(exitCode: number): void;
}

function plainRecord(value: unknown): value is object {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.getPrototypeOf(value) === Object.prototype &&
		!("toJSON" in value)
	);
}

/** Only ordinary deltas can drop the growing message and partial before serialization (senpi#9231). */
function snapshotEvent(event: object): string | { raw: string } {
	if ("type" in event && event.type === "message_update" && plainRecord(event)) {
		const update = event as Extract<AgentSessionEvent, { type: "message_update" }>;
		const { message, assistantMessageEvent: delta } = update;
		if (
			plainRecord(message) &&
			message.role === "assistant" &&
			plainRecord(delta) &&
			(delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta") &&
			delta.partial === message &&
			typeof delta.delta === "string" &&
			Number.isInteger(delta.contentIndex)
		) {
			return serializeJsonLine(toJsonEvent(update));
		}
	}
	// Preserve the original JSON snapshot and defer projection errors (including shutdown) until flush.
	return { raw: serializeJsonLine(event) };
}

/**
 * The stdio RPC host's sink: one JSON line per record, `message_update` events through their JSON projection. An event
 * the projection rejects is answered on the wire as `invalid_stream_event` and ends the host, instead of the error
 * escaping the event flush.
 */
export function createRpcStdoutSink(io: RpcStdoutIo): RpcConnectionSink {
	function projectLine(line: string): string {
		const value = JSON.parse(line) as { type?: string; sessionId?: string };
		try {
			return JSON.stringify(value.type === "message_update" ? toJsonEvent(value as AgentSessionEvent) : value);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			queueMicrotask(() => io.shutdown(1));
			return JSON.stringify({
				type: "response",
				command: "prompt",
				success: false,
				errorCode: "invalid_stream_event",
				error: error.message,
				sessionId: value.sessionId,
			});
		}
	}

	function writeRaw(chunk: string): void {
		const linearized = chunk
			.split("\n")
			.filter((line) => line.length > 0)
			.map(projectLine)
			.join("\n");
		io.write(linearized.length > 0 ? `${linearized}\n` : "");
	}

	return {
		writeRaw,
		createEventOutputBuffer(scheduleFlush) {
			return createRpcEventBatchBuffer(
				writeRaw,
				snapshotEvent,
				(lines) => {
					let chunk = "";
					for (const line of lines) chunk += typeof line === "string" ? line : `${projectLine(line.raw)}\n`;
					io.write(chunk);
				},
				scheduleFlush,
			);
		},
		waitForBackpressure: () => io.waitForBackpressure(),
	};
}
