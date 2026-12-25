// ChildHostCalls: every host call attaches an abort listener; once the call settles that listener must be released,
// or a long-lived job signal (the module job's never-aborted signal) keeps one closure per finished call.
import { describe, expect, it, vi } from "vitest";
import { ChildHostCalls } from "./host-calls-child.ts";
import type { ToolChildMessage } from "./protocol.ts";

function recordingChannel() {
	const sent: ToolChildMessage[] = [];
	return {
		sent,
		channel: {
			send: (frame: ToolChildMessage) => {
				sent.push(frame);
				return true;
			},
		},
	};
}

describe("ChildHostCalls abort listeners", () => {
	it("removes the abort listener when a call settles", async () => {
		const { channel, sent } = recordingChannel();
		const calls = new ChildHostCalls(channel);
		const signal = new AbortController().signal;
		const added: unknown[] = [];
		const removed: unknown[] = [];
		const add = signal.addEventListener.bind(signal);
		const remove = signal.removeEventListener.bind(signal);
		vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
			added.push(args[1]);
			add(...args);
		});
		vi.spyOn(signal, "removeEventListener").mockImplementation((...args) => {
			removed.push(args[1]);
			remove(...args);
		});
		for (let index = 0; index < 20; index++) {
			const pending = calls.call("j1", { kind: "tool", name: "t", args: null }, signal);
			const frame = sent.at(-1);
			if (frame?.type !== "host_call") throw new Error("expected a host_call frame");
			calls.handle({ type: "host_reply", callId: frame.callId, value: "ok" });
			await expect(pending).resolves.toBe("ok");
		}
		expect(added).toHaveLength(20);
		expect(removed).toEqual(added);
	});

	it("settles a pending call as cancelled when its signal aborts", async () => {
		const { channel, sent } = recordingChannel();
		const calls = new ChildHostCalls(channel);
		const controller = new AbortController();
		const pending = calls.call("j1", { kind: "tool", name: "t", args: null }, controller.signal);
		expect(sent.map((frame) => frame.type)).toEqual(["host_call"]);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ code: "tool_child_cancelled" });
	});
});
