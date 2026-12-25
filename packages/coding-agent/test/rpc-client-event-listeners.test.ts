import { describe, expect, test, vi } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

describe("RpcClient event listener containment", () => {
	test("reports a throwing listener and still delivers the event to the listeners after it", () => {
		const client = new RpcClient();
		const delivered: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			client.onEvent(() => {
				throw new Error("listener boom");
			});
			client.onEvent((event) => {
				delivered.push(event.type);
			});
			// biome-ignore lint/complexity/useLiteralKeys: access the private client lease for a focused unit test
			client["sessionId"] = "owned";
			// biome-ignore lint/complexity/useLiteralKeys: access the private parser seam for a focused unit test
			client["handleLine"](JSON.stringify({ type: "agent_idle", sessionId: "owned" }));
			expect(delivered).toEqual(["agent_idle"]);
			expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain("listener boom");
		} finally {
			stderr.mockRestore();
		}
	});

	test("contains a throwing listener while delivering buffered pre-lease events", () => {
		const client = new RpcClient();
		const delivered: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			// biome-ignore lint/complexity/useLiteralKeys: drive the private pending-open seam for a focused unit test
			client["pendingOpenSession"] = true;
			// biome-ignore lint/complexity/useLiteralKeys: access the private parser seam for a focused unit test
			client["handleLine"](JSON.stringify({ type: "agent_idle", sessionId: "owned" }));
			client.onEvent(() => {
				throw new Error("buffered listener boom");
			});
			client.onEvent((event) => {
				delivered.push(event.type);
			});
			// biome-ignore lint/complexity/useLiteralKeys: access the private client lease for a focused unit test
			client["sessionId"] = "owned";
			// biome-ignore lint/complexity/useLiteralKeys: drive the private flush seam for a focused unit test
			expect(() => client["flushPendingSessionEvents"]()).not.toThrow();
			expect(delivered).toEqual(["agent_idle"]);
			expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain("buffered listener boom");
		} finally {
			stderr.mockRestore();
		}
	});

	test("still ignores a line that is not JSON", () => {
		const client = new RpcClient();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			// biome-ignore lint/complexity/useLiteralKeys: access the private parser seam for a focused unit test
			expect(() => client["handleLine"]("not json")).not.toThrow();
			// biome-ignore lint/complexity/useLiteralKeys: access the private parser seam for a focused unit test
			expect(() => client["handleLine"]("null")).not.toThrow();
			expect(stderr).not.toHaveBeenCalled();
		} finally {
			stderr.mockRestore();
		}
	});
});
