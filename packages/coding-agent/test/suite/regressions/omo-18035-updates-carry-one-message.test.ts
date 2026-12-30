import { expect, it } from "vitest";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";

const MESSAGE = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(4_000) }] };

async function sent(event: Record<string, unknown>) {
	const chunks: string[] = [];
	const writer = new SessionEventWriter((chunk) => {
		chunks.push(String(chunk));
	});
	writer.enqueue("s", {
		type: "message_update",
		message: MESSAGE,
		assistantMessageEvent: { ...event, partial: MESSAGE },
	});
	await writer.flush();
	const lines = chunks
		.join("")
		.split("\n")
		.filter((line) => line !== "");
	expect(lines).toHaveLength(1);
	return JSON.parse(lines[0] ?? "");
}

// oh-my-openagent#18035: every update carried the whole message so far twice, once as `message`, once as `partial`.
it.each(["text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end"])(
	"sends the message so far once with %s",
	async (type) => {
		const update = await sent({ type, contentIndex: 0 });

		expect(update.message).toEqual(MESSAGE);
		expect(update.assistantMessageEvent).toEqual({ type, contentIndex: 0, partial: null });
	},
);

// The desktop app shows a call that is still being written from this copy.
it.each(["toolcall_start", "toolcall_delta", "toolcall_end"])("keeps the copy with %s", async (type) => {
	expect((await sent({ type, contentIndex: 0 })).assistantMessageEvent.partial).toEqual(MESSAGE);
});
