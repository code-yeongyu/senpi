import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type EndpointOptions, endpoint } from "../../../test/helpers/attach-endpoint.ts";
import type { SessionRecord } from "./session-client.ts";
import { SocketSessionClient } from "./socket-session-client.ts";

const snapshot = {
	state: { sessionId: "live", isStreaming: true },
	entries: [{ id: "recent" }],
	next_before: "recent",
	history_truncated: true,
	markerId: "cut",
};
const marker = { type: "snapshot_marker", markerId: "cut" };

// #9993: the shared node:net JSONL server authenticates an actual Unix socket. Hold the
// snapshot and command replies so records can cross each response in either order.
async function fixture(options: EndpointOptions = {}, ref = "dura") {
	const directory = await mkdtemp(join(tmpdir(), "attach-"));
	const host = await endpoint({
		...options,
		directory,
		hold: ["get_snapshot", "get_commands", "prompt", ...(options.hold ?? [])],
		answer: options.answer ?? (() => "none"),
	});
	const client = new SocketSessionClient({
		address: `unix://${host.path}`,
		ref,
		telemetryConsent: "declined",
		requestDeadlineMs: 2000,
	});
	async function reply(type: string, fields: object) {
		const command = await host.command(type);
		host.send({ type: "response", command: type, id: command.id, success: true, ...fields });
		return command;
	}
	async function attach(listener: (record: SessionRecord) => void = () => {}) {
		const ready = client.attach(listener);
		await Promise.race([host.command("get_snapshot"), ready]);
		host.send(marker);
		await reply("get_snapshot", { data: snapshot });
		await reply("get_commands", { data: { commands: [] } });
		return ready;
	}
	return {
		host,
		client,
		attach,
		reply,
		async [Symbol.asyncDispose]() {
			try {
				await host.close();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
	};
}

describe("SocketSessionClient", () => {
	it("subscribes before the snapshot and delivers exactly the records after its marker, snapshot first", async () => {
		await using rig = await fixture();
		const { client, host, reply } = rig;
		const seen: string[] = [];
		const states: string[] = [];
		const unsubscribe = client.link.subscribe((state) => states.push(state));
		const delivered = Promise.withResolvers<void>();
		const ready = client.attach((record) => {
			seen.push(record.type);
			if (record.type === "agent_end") delivered.resolve();
		});
		await host.command("get_snapshot");
		host.send({ ...marker, markerId: "other" });
		host.send({ type: "turn_end" });
		host.send(marker);
		host.send({ type: "agent_start" });
		await reply("get_snapshot", { data: snapshot });
		await host.command("get_commands");
		host.send({ type: "turn_start" });
		await reply("get_commands", { data: { commands: [{ name: "review" }] } });
		const initial = await ready;
		seen.push(initial.marker);
		host.send({ type: "agent_end" });
		await delivered.promise;
		expect(seen).toEqual(["cut", "agent_start", "turn_start", "agent_end"]);
		expect(initial).toEqual({
			state: snapshot.state,
			entries: snapshot.entries,
			nextBefore: "recent",
			marker: "cut",
			commands: [{ name: "review" }],
		});
		expect(host.commands).toMatchObject([
			{
				type: "set_client_info",
				width: 80,
				capabilities: ["interactive_user", "question", "grant_select", "secret_input_v1"],
			},
			{ type: "list_sessions", observe: true },
			{ type: "attach_session", sessionId: "live", durableSessionId: "durable", telemetry: { consent: "declined" } },
			{ type: "subscribe_sessions", sessions: { ids: ["live"] }, mirror: "all", dialogs: true },
			{ type: "get_snapshot", sessionId: "live", observe: true },
			{ type: "get_commands", sessionId: "live" },
		]);
		expect(client.link.get()).toBe("live");
		expect(states).toEqual(["connecting", "live"]);
		unsubscribe();
		expect(await client.leave()).toBe("detached");
		expect(host.commands.at(-1)).toMatchObject({ type: "release_attachment", sessionId: "live" });
		expect(client.link.get()).toBe("closed");
		expect(states).toEqual(["connecting", "live"]);
	});

	// #9993: the terminal lists its durable identity only as sessionId but checks both fields on attach.
	it("uses the terminal session id for both identities when the listing omits durableSessionId", async () => {
		await using rig = await fixture({ hold: ["list_sessions"] }, "live");
		const ready = rig.attach();
		await rig.reply("list_sessions", {
			data: { sessions: [{ sessionId: "live", surface: "tui", retain_on_disconnect: true }] },
		});
		expect((await ready).marker).toBe("cut");
		expect(await rig.host.command("attach_session")).toMatchObject({ sessionId: "live", durableSessionId: "live" });
		expect(rig.client.link.get()).toBe("live");
	});

	it("waits for a matching marker after the reply and tolerates a refused command listing", async () => {
		await using rig = await fixture();
		const { client, host, reply } = rig;
		const seen: string[] = [];
		const ready = client.attach((record) => seen.push(record.type));
		await reply("get_snapshot", { data: snapshot });
		host.send({ ...marker, markerId: "unrelated" });
		host.send({ type: "agent_end" });
		host.send(marker);
		host.send({ type: "agent_start" });
		await reply("get_commands", { success: false, error: "unsupported" });
		const initial = await ready;
		expect(initial.commands).toEqual([]);
		expect(initial.commandsError).toMatchObject({ code: "refused", message: "unsupported" });
		await client.abort({ intent: "interrupt", id: "halt" });
		expect(host.commands.at(-1)).toMatchObject({
			type: "abort",
			sessionId: "live",
			intent: "abort",
			effectId: "halt",
		});
		expect(seen).toEqual(["agent_start"]);
	});

	it("closes on a non-retained session without attaching", async () => {
		await using rig = await fixture({ retained: false });
		await expect(rig.client.attach(() => {})).rejects.toMatchObject({ code: "attachment_refused" });
		expect(rig.client.link.get()).toBe("closed");
		expect(rig.host.commands.map((command) => command.type)).toEqual(["set_client_info", "list_sessions"]);
	});

	it("rejects attach on disconnect after the snapshot response but before its marker", async () => {
		await using rig = await fixture();
		const ready = rig.client.attach(() => {});
		await rig.reply("get_snapshot", { data: snapshot });
		rig.host.disconnect();
		await expect(ready).rejects.toMatchObject({ name: "SessionClientError", code: "link_closed" });
		expect(rig.client.link.get()).toBe("closed");
		expect(rig.host.commands.at(-1)?.type).toBe("get_snapshot");
	});

	it("folds deltas from starts and authoritative messages without changing previously delivered updates", async () => {
		await using rig = await fixture();
		const updates: Extract<SessionRecord, { type: "message_update" }>[] = [];
		await rig.attach((record) => {
			if (record.type === "message_update") updates.push(record);
		});
		const message = { role: "assistant", content: [] };
		const toolCall = { type: "toolCall", id: "t", name: "read", arguments: { path: "a" } };
		function update(assistantMessageEvent: object, cumulative?: object) {
			rig.host.send({
				type: "message_update",
				entryId: "entry",
				assistantMessageEvent,
				usage: { output: 7 },
				message: cumulative,
			});
		}
		rig.host.send({ type: "message_start", message });
		update({ type: "text_start", contentIndex: 0 });
		update({ type: "text_delta", contentIndex: 0, delta: "he" });
		update({ type: "text_delta", contentIndex: 0, delta: "llo" });
		update({ type: "thinking_start", contentIndex: 1 });
		update({ type: "thinking_delta", contentIndex: 1, delta: "why" });
		update({ type: "toolcall_start", contentIndex: 2, id: "t", toolName: "read" });
		update({ type: "toolcall_end", contentIndex: 2, toolCall });
		const authoritative = { ...message, content: [{ type: "text", text: "new" }] };
		update({ type: "text_delta", contentIndex: 0, delta: "ignored" }, authoritative);
		update({ type: "text_delta", contentIndex: 0, delta: "!" });
		rig.host.send({ type: "message_end", message: authoritative });
		update({ type: "text_delta", contentIndex: 0, delta: "orphan" });
		// The history response follows the updates on the same socket.
		const page = await rig.client.history("recent", 3);
		expect(rig.host.commands.at(-1)).toMatchObject({
			type: "get_entries",
			sessionId: "live",
			before: "recent",
			tail: 3,
			observe: true,
		});
		expect(page).toMatchObject({ entries: [{ id: "history" }], nextBefore: null });
		expect(updates).toHaveLength(10);
		expect(updates[0].message?.content).toEqual([{ type: "text", text: "" }]);
		expect(updates[1].message?.content).toEqual([{ type: "text", text: "he" }]);
		expect(updates[3].message?.content[1]).toEqual({ type: "thinking", thinking: "" });
		expect(updates[5].message?.content[2]).toEqual({ ...toolCall, arguments: {} });
		expect(updates[6]).toMatchObject({
			sessionId: "live",
			entryId: "entry",
			message: {
				usage: { output: 7 },
				content: [{ type: "text", text: "hello" }, { type: "thinking", thinking: "why" }, toolCall],
			},
		});
		expect(updates[7]).toMatchObject({ sessionId: "live", entryId: "entry", message: authoritative });
		expect(updates[8].message?.content).toEqual([{ type: "text", text: "new!" }]);
		expect(updates[9].message).toBeNull();
	});

	it.each([
		{
			data: { disposition: "started", clientMessageId: "server" },
			expected: { disposition: "started", clientMessageId: "server" },
		},
		{
			data: { disposition: "queued", duplicate: true },
			expected: { disposition: "queued", duplicate: true, clientMessageId: "input" },
		},
		{
			data: { disposition: "handled", replayed: true },
			expected: { disposition: "handled", replayed: true, clientMessageId: "input" },
		},
		{
			data: { disposition: "held", replayed: true },
			expected: { disposition: "held", replayed: true, clientMessageId: "input" },
		},
	])("returns the $data.disposition prompt receipt with the input identity", async ({ data, expected }) => {
		await using rig = await fixture();
		await rig.attach();
		const receipt = rig.client.prompt({ text: "Continue" }, { whenBusy: "followUp", id: "input" });
		const command = await rig.reply("prompt", { data });
		expect(command).toMatchObject({
			sessionId: "live",
			message: "Continue",
			clientMessageId: "input",
			streamingBehavior: "followUp",
		});
		expect(await receipt).toEqual(expected);
	});

	it("reports the input id when the host reads the prompt but disconnects before acknowledging it", async () => {
		await using rig = await fixture();
		await rig.attach();
		const receipt = rig.client.prompt({ text: "Continue" }, { whenBusy: "steer", id: "lost" });
		await rig.host.command("prompt");
		rig.host.disconnect();
		await expect(receipt).rejects.toMatchObject({
			name: "SessionClientError",
			code: "outcome_unknown",
			message: "Prompt acknowledgement not received",
			details: { clientMessageId: "lost" },
		});
		expect(rig.client.link.get()).toBe("closed");
	});

	it("distinguishes a refused prompt from a lost acknowledgement", async () => {
		await using rig = await fixture();
		await rig.attach();
		const receipt = rig.client.prompt({ text: "Continue" }, { whenBusy: "steer", id: "denied" });
		await rig.reply("prompt", { success: false, error: "stale_leaf" });
		await expect(receipt).rejects.toMatchObject({ code: "refused", message: "stale_leaf" });
	});

	it.each([
		{ reply: {}, result: "applied" },
		{ reply: { disposition: "applied" }, result: "applied" },
		{ reply: { disposition: "replay" }, result: "applied" },
		{ reply: { disposition: "already_answered" }, result: "already_settled" },
		{ reply: { disposition: "unknown" }, result: "already_settled" },
		{ reply: { success: false, error: "question_already_resolved" }, result: "already_settled" },
		{ reply: { success: false, error: "unknown_extension_ui_request" }, result: "already_settled" },
		{ reply: { success: false, error: "unknown_request" }, result: "already_settled" },
	])("maps the dialog receipt $reply to $result", async ({ reply, result }) => {
		await using rig = await fixture();
		await rig.attach();
		const answer = rig.client.answer("dialog", { confirmed: true }, { id: "attempt" });
		const command = await rig.reply("extension_ui_response", reply);
		expect(command).toMatchObject({ sessionId: "live", uiRequestId: "dialog", answerId: "attempt", confirmed: true });
		expect(await answer).toBe(result);
	});

	// #9993: the terminal's answer ledger refuses a different answer id for the same question.
	it("treats a second answer refused as already_answered as settled", async () => {
		await using rig = await fixture({
			answer: (command) => (command.answerId === "second" ? { error: "already_answered" } : undefined),
		});
		await rig.attach();
		expect(await rig.client.answer("question", { comment: "yes", answers: {} }, { id: "first" })).toBe("applied");
		expect(await rig.client.answer("question", { cancelled: true }, { id: "second" })).toBe("already_settled");
	});

	it("does not treat an incomplete answer as a settled dialog", async () => {
		await using rig = await fixture();
		await rig.attach();
		const answer = rig.client.answer("dialog", { answers: {} }, { id: "attempt" });
		await rig.reply("extension_ui_response", { success: false, error: "question_incomplete" });
		await expect(answer).rejects.toMatchObject({ code: "refused", message: "question_incomplete" });
	});
});
