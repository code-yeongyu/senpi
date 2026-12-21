import { describe, expect, it, vi } from "vitest";
import { startWebSocketLiveness } from "../src/api/websocket-liveness.ts";

describe("websocket liveness transport activity", () => {
	it("reports pong frames as transport activity", () => {
		const listeners = new Map<string, (event: unknown) => void>();
		const socket = {
			ping: vi.fn(),
			addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
			removeEventListener: () => {},
		};
		const onActivity = vi.fn();
		const monitor = startWebSocketLiveness(socket, () => {}, undefined, onActivity);
		listeners.get("pong")?.({});
		expect(onActivity).toHaveBeenCalledTimes(1);
		monitor.stop();
	});
});
