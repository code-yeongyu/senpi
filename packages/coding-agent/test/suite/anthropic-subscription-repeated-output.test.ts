import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readStoredBinding } from "../../src/core/extensions/builtin/anthropic-subscription/session-binding-store.ts";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
} from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { registerSessionRegistry } from "../../src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts";
import {
	sentHashPrefixDigest,
	sentMessageHashes,
	sentMessages,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-sync.ts";
import { streamAnthropicSubscription } from "../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { toolWatch } from "../../src/core/extensions/builtin/anthropic-subscription/tool-watch.ts";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import {
	assistant,
	type BranchEntry,
	cleanupRestartFixture,
	context,
	emit,
	fakeExtension,
	residentEntry,
	sessionFixture,
} from "../helpers/anthropic-subscription-restart-fixture.ts";
import { sentByLane, TEST_MODEL } from "../helpers/anthropic-subscription-sent-messages.ts";

const OUTPUT = Array.from({ length: 20 }, (_, row) => `row ${row} of the finished cell`).join("\n");

const WATCH_SESSION = "repeated-output-watch";
const WATCH_KEY = toolWatch.sessionKey(WATCH_SESSION);

function carrying(heading: string) {
	return {
		content: [{ type: "text" as const, text: `${heading}\n${OUTPUT}` }],
		details: { repeatableText: [{ source: "eval cell c1", start: heading.length + 1, length: OUTPUT.length }] },
	};
}

function peekedBranch() {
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
	return { sessionFile, branch };
}

async function storedPrefixHash(branch: BranchEntry[], sessionFile: string, eventContext: ExtensionContext) {
	const extension = fakeExtension(branch);
	registerSessionRegistry(extension.api);
	residentEntry();
	await emit(extension.handlers, "message_end", { type: "message_end", message: assistant() }, eventContext);
	return readStoredBinding(sessionFile);
}

afterEach(() => {
	vi.unstubAllEnvs();
	cleanupRestartFixture();
	resetSdkBoundary();
	toolWatch.deleteSession(WATCH_KEY);
});

describe("a peeked cell's notice on the Claude subscription lane", () => {
	it("sends the output once and stores the hashes of what it sent for a restart", async () => {
		const { sessionFile, branch } = peekedBranch();
		const eventContext = context(sessionFile, branch);
		const converted = convertToLlm((await eventContext.sessionManager.buildSessionContext()).messages);

		const sent = await sentByLane(converted);

		expect(converted.filter((message) => JSON.stringify(message.content).includes("row 3 of"))).toHaveLength(2);
		expect(sent.filter((message) => JSON.stringify(message.content).includes("row 3 of"))).toHaveLength(1);

		const hashes = sentMessageHashes(sentMessages({ messages: sent }));
		expect(await storedPrefixHash(branch, sessionFile, eventContext)).toMatchObject({
			sentCount: 3,
			sentPrefixHash: sentHashPrefixDigest(hashes),
		});
	});

	it("stores the hashes of whole copies when Claude Code compacts its own conversation", async () => {
		const { sessionFile, branch } = peekedBranch();
		const cwd = dirname(sessionFile);
		vi.stubEnv("SENPI_CODING_AGENT_DIR", cwd);
		writeFileSync(
			join(cwd, "settings.json"),
			JSON.stringify({ claudeSdkOauthProvider: { systemPromptMode: "full", compactionOwner: "sdk" } }),
		);
		const eventContext = { ...context(sessionFile, branch), cwd };
		const converted = convertToLlm((await eventContext.sessionManager.buildSessionContext()).messages);

		expect(await storedPrefixHash(branch, sessionFile, eventContext)).toMatchObject({
			sentCount: 3,
			sentPrefixHash: sentHashPrefixDigest(sentMessageHashes(sentMessages({ messages: converted }))),
		});
	});

	it("keeps the whole output of a repeated peek for a request that must recover it", async () => {
		overrideSdkBoundary({
			query: () => {
				throw new Error("no Claude Code in this test");
			},
		});
		const peek = {
			...carrying("Eval cell c1 (js) is completed."),
			toolCallId: "p1",
			toolName: "eval",
			isError: false,
		};
		const messages: Message[] = [
			{ ...carrying("Detached eval cell c1 (js) completed."), role: "user", timestamp: 1 },
			{
				...assistant(),
				content: [{ type: "toolCall", id: "p1", name: "eval", arguments: {} }],
				stopReason: "toolUse",
			},
			{ ...peek, role: "toolResult", timestamp: 2 },
		];

		await streamAnthropicSubscription(
			TEST_MODEL,
			{ messages },
			{ cwd: process.cwd(), sessionId: WATCH_SESSION },
		).result();

		expect(toolWatch.getCompletedToolCall(WATCH_KEY, "p1")?.content).toContain(OUTPUT);
	});
});
