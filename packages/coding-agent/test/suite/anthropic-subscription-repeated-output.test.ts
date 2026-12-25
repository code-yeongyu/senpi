import { afterEach, describe, expect, it } from "vitest";
import { readStoredBinding } from "../../src/core/extensions/builtin/anthropic-subscription/session-binding-store.ts";
import { registerSessionRegistry } from "../../src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts";
import {
	sentHashPrefixDigest,
	sentMessageHashes,
	sentMessages,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-sync.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import {
	assistant,
	cleanupRestartFixture,
	context,
	emit,
	fakeExtension,
	residentEntry,
	sessionFixture,
} from "../helpers/anthropic-subscription-restart-fixture.ts";
import { sentByLane } from "../helpers/anthropic-subscription-sent-messages.ts";

const OUTPUT = Array.from({ length: 20 }, (_, row) => `row ${row} of the finished cell`).join("\n");

function carrying(heading: string) {
	return {
		content: [{ type: "text" as const, text: `${heading}\n${OUTPUT}` }],
		details: { repeatableText: [{ source: "eval cell c1", start: heading.length + 1, length: OUTPUT.length }] },
	};
}

afterEach(cleanupRestartFixture);

describe("a peeked cell's notice on the Claude subscription lane", () => {
	it("sends the output once and stores the hashes of what it sent for a restart", async () => {
		const { sessionFile, branch } = sessionFixture();
		const call = { ...assistant(), content: [{ type: "toolCall", id: "p1", name: "eval", arguments: {} }] };
		const peek = {
			...carrying("Eval cell c1 (js) is completed."),
			toolCallId: "p1",
			toolName: "eval",
			isError: false,
		};
		branch.push(
			{ type: "message", id: "call", message: { ...call, stopReason: "toolUse" } },
			{ type: "message", id: "peek", message: { ...peek, role: "toolResult", timestamp: 2 } },
			{
				...carrying("Detached eval cell c1 (js) completed."),
				type: "custom_message",
				id: "notice",
				customType: "senpi-codemode:notification",
				display: false,
			},
		);
		const eventContext = context(sessionFile, branch);
		const converted = convertToLlm((await eventContext.sessionManager.buildSessionContext()).messages);

		const sent = await sentByLane(converted);

		expect(converted.filter((message) => JSON.stringify(message.content).includes("row 3 of"))).toHaveLength(2);
		expect(sent.filter((message) => JSON.stringify(message.content).includes("row 3 of"))).toHaveLength(1);

		const extension = fakeExtension(branch);
		registerSessionRegistry(extension.api);
		residentEntry();
		await emit(extension.handlers, "message_end", { type: "message_end", message: assistant() }, eventContext);

		const hashes = sentMessageHashes(sentMessages({ messages: sent }));
		expect(await readStoredBinding(sessionFile)).toMatchObject({
			sentCount: 3,
			sentPrefixHash: sentHashPrefixDigest(hashes),
		});
	});
});
