import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readStoredBinding } from "../../src/core/extensions/builtin/anthropic-subscription/session-binding-store.ts";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
} from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { sentOncePerRequest } from "../../src/core/extensions/builtin/anthropic-subscription/sent-once.ts";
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
	SESSION_ID,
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

	it("does not point at a message from the time Claude Code compacted its own conversation", () => {
		const notice = (timestamp: number): Message => ({
			...carrying("Detached eval cell c1 (js) completed."),
			role: "user",
			timestamp,
		});
		const messages = [notice(1), assistant(), notice(2), assistant(), notice(3)];
		const whole = (sent: Message[]) => sent.map((message) => JSON.stringify(message.content).includes("row 3 of"));

		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER", "sdk");
		sentOncePerRequest(messages.slice(0, 2), "handed-back", process.cwd());
		sentOncePerRequest([], "handed-back", process.cwd());
		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER", "senpi");

		expect(whole(sentOncePerRequest(messages, "handed-back", process.cwd()))).toEqual([
			true,
			false,
			true,
			false,
			false,
		]);
		expect(whole(sentOncePerRequest(messages, "another", process.cwd()))).toEqual([true, false, false, false, false]);
	});

	it("sends a repeat once again after senpi compacted what Claude Code had before", async () => {
		const { sessionFile, branch } = sessionFixture();
		const notice: Message = { ...carrying("Detached eval cell c1 (js) completed."), role: "user", timestamp: 1 };
		const extension = fakeExtension(branch);
		registerSessionRegistry(extension.api);

		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER", "sdk");
		sentOncePerRequest([notice, assistant(), notice, assistant()], SESSION_ID, process.cwd());
		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER", "senpi");
		const compacted = { type: "session_compact", accepted: true };
		await emit(extension.handlers, "session_compact", compacted, context(sessionFile, branch));

		const sent = sentOncePerRequest([notice, assistant(), notice], SESSION_ID, process.cwd());
		expect(sent.filter((message) => JSON.stringify(message.content).includes("row 3 of"))).toHaveLength(1);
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
