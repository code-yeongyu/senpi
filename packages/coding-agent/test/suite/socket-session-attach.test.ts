import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { AttachClient } from "../../src/modes/interactive/attach-client.ts";
import type { SessionRecord } from "../../src/modes/interactive/session-client.ts";
import { SocketSessionClient } from "../../src/modes/interactive/socket-session-client.ts";
import { endpoint } from "../helpers/attach-endpoint.ts";
import { startEndpoint } from "../helpers/session-control-fixture.ts";
import { getMessageText } from "./harness.ts";

async function opening() {
	const host = await endpoint({ hold: ["attach_session", "get_snapshot", "get_commands"] });
	const client = new SocketSessionClient({ address: host.path, ref: "live" });
	const records: SessionRecord[] = [];
	const ready = client.attach((record) => records.push(record));
	async function reply(type: string, data: object) {
		const command = await host.command(type);
		host.send({ type: "response", command: type, id: command.id, success: true, data });
	}
	function sendSnapshot() {
		return reply("get_snapshot", {
			markerId: "cut",
			state: { isStreaming: true },
			entries: [],
			next_before: null,
		});
	}
	const delta = (text: string) =>
		host.send({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
			usage: { output: 4 },
		});
	await host.command("attach_session");
	return {
		host,
		client,
		records,
		delta,
		sendSnapshot,
		async finish() {
			await reply("get_commands", { commands: [] });
			return ready;
		},
		acknowledge: () => reply("attach_session", { sessionId: "live", attached: true }),
		async [Symbol.asyncDispose]() {
			try {
				await client.leave();
			} finally {
				await host.close();
			}
		},
	};
}

describe("Socket session attachment (#9993)", () => {
	it("receives the real terminal owner's running answer before the turn ends", async () => {
		const { harness, endpoint: owner, socket } = await startEndpoint();
		const client = new SocketSessionClient({ address: socket, ref: harness.session.sessionId });
		const third = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const fourth = Promise.withResolvers<string>();
		const unsubscribe = harness.agent.subscribe((event) => {
			if (event.type !== "message_update") return;
			const delta = event.assistantMessageEvent;
			if (delta.type !== "text_delta" || delta.contentIndex !== 2) return;
			third.resolve();
			return resume.promise;
		});
		harness.setResponses([fauxAssistantMessage(["a", "b", "c", "d"].map(fauxText))]);
		const turn = harness.session.prompt("Write a four-part answer");
		try {
			await third.promise;
			const initial = await client.attach((record) => {
				if (record.type === "message_update" && record.assistantMessageEvent.type === "text_delta")
					fourth.resolve(getMessageText(record.message));
				if (record.type === "message_end") fourth.resolve("missing live update");
			});
			expect(getMessageText(initial.streamingMessage)).toBe("a\nb\nc");
			resume.resolve();
			expect(await fourth.promise).toBe("a\nb\nc\nd");
		} finally {
			resume.resolve();
			unsubscribe();
			await turn;
			await client.leave();
			await owner.dispose();
			harness.cleanup();
		}
	});

	it.each(["before", "after"] as const)("keeps the prefix with marker %s reply", async (order) => {
		await using rig = await opening();
		// The attachment baseline precedes the attach_session acknowledgement.
		rig.host.send({ type: "message_start", message: { role: "assistant", content: [] } });
		rig.delta("one ");
		rig.delta("two ");
		await rig.acknowledge();
		await rig.host.command("get_snapshot");
		rig.delta("three ");
		if (order === "after") await rig.sendSnapshot();
		rig.host.send({ type: "snapshot_marker", markerId: "cut" });
		rig.delta("four");
		if (order === "before") await rig.sendSnapshot();
		const snapshot = await rig.finish();
		await rig.client.history("recent", 1);
		expect(rig.records).toMatchObject([
			{ type: "message_update", message: { content: [{ text: "one two three four" }] } },
		]);
		expect(snapshot.streamingMessage?.content).toMatchObject([{ text: "one two three " }]);
	});

	it("refuses another attach without disturbing the live connection", async () => {
		await using rig = await opening();
		await rig.acknowledge();
		await rig.host.command("get_snapshot");
		rig.host.send({ type: "snapshot_marker", markerId: "cut" });
		await rig.sendSnapshot();
		await rig.finish();
		// A broken client must not open a second socket that outlives the fixture.
		const connect = vi.spyOn(AttachClient.prototype, "connect").mockRejectedValue(new Error("second socket"));
		try {
			await expect(rig.client.attach(() => {})).rejects.toMatchObject({ code: "refused" });
			expect(rig.client.link.get()).toBe("live");
			expect((await rig.client.history("recent", 1)).entries).toHaveLength(1);
		} finally {
			connect.mockRestore();
		}
	});
});
