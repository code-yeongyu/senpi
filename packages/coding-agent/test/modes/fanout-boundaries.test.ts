// The RPC event fanout boundaries: capabilities cleared only for a registered connection, a failed queue retiring the
// connection owner and reporting it closed, no events after a failed write, and no ping once recovery is disabled.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_PLACEHOLDERS_CAPABILITY } from "../../src/modes/rpc/custom-capability.ts";
import { SessionEventFanout } from "../../src/modes/rpc/session-event-fanout.ts";
import { SocketEventQueueStallError, SocketEventSinkActor } from "../../src/modes/rpc/socket-event-fanout.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function neverDrainedSink(writes: string[]) {
	return {
		writeRaw: (chunk: string) => void writes.push(chunk),
		waitForBackpressure: () => new Promise<void>(() => {}),
	};
}

describe("session event fanout capabilities", () => {
	it("clears the recorded capabilities of a registered connection only", () => {
		const fanout = new SessionEventFanout();
		fanout.registerConnection("peer", { ...neverDrainedSink([]), close: () => {} });
		fanout.setConnectionCapabilities("peer", [MEDIA_PLACEHOLDERS_CAPABILITY]);

		fanout.clearConnectionCapabilities("peer");
		fanout.clearConnectionCapabilities("ghost");

		expect(fanout.hasRegisteredConnectionCapabilities("peer")).toBe(false);
		expect(fanout.getConnectionCapabilities("peer")).toBeUndefined();
		expect(fanout.hasRegisteredConnectionCapabilities("ghost")).toBe(false);
	});
});

describe("session event fanout on a failed event queue", () => {
	function overflowingFanout(onClosed: (id: string) => void) {
		const fanout = new SessionEventFanout();
		fanout.onConnectionClosed = onClosed;
		const writes: string[] = [];
		fanout.registerConnection("peer", { ...neverDrainedSink(writes), close: () => {} }, { maxQueueBytes: 8 });
		const registered = fanout.get("peer");
		if (registered === undefined) throw new Error("peer not registered");
		registered.actor.enqueue("a\n");
		registered.actor.enqueue("0123456789\n");
		return { fanout, registered };
	}

	it("retires the connection owner", () => {
		const { registered } = overflowingFanout(() => {});

		expect(registered.owner.retired).toBe(true);
	});

	it("reports the connection closed and removes it", () => {
		const closed: string[] = [];
		const { fanout } = overflowingFanout((id) => void closed.push(id));

		expect(closed).toEqual(["peer"]);
		expect(fanout.get("peer")).toBeUndefined();
	});
});

describe("the socket event sink after failures and recovery", () => {
	it("refuses further events after a write failed", async () => {
		const writes: string[] = [];
		let failWrite = true;
		const sink = {
			writeRaw: (chunk: string) => {
				writes.push(chunk);
				if (failWrite) throw new Error("write failed");
			},
			waitForBackpressure: async () => {},
		};
		const failures: unknown[] = [];
		const actor = new SocketEventSinkActor(sink, (cause) => void failures.push(cause));
		actor.enqueue("a\n");
		await expect(actor.flush()).rejects.toThrow("write failed");

		failWrite = false;
		actor.enqueue("b\n");
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(writes).toEqual(["a\n"]);
		expect(failures).toHaveLength(1);
	});

	it("reports a stall, not a ping error, when recovery was disabled before the deadline", async () => {
		vi.useFakeTimers();
		const writes: string[] = [];
		const sink = neverDrainedSink(writes);
		const failures: unknown[] = [];
		const actor = new SocketEventSinkActor(sink, (cause) => void failures.push(cause), 1024, 500);
		actor.enableRecovery(() => ({ empty: true, sessions: [], release: () => {}, next: async () => undefined }));
		actor.enqueue("a\n");

		await vi.advanceTimersByTimeAsync(500);
		actor.disableRecovery();
		await vi.advanceTimersByTimeAsync(500);

		expect(failures).toEqual([expect.any(SocketEventQueueStallError)]);
		expect(writes.at(-1)).toBe('{"type":"overflow","error":"stalled, resync required"}\n');
	});
});
