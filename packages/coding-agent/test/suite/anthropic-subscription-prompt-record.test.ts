import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { Options, SDKUserMessage } from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { storedBindingFromEntry } from "../../src/core/extensions/builtin/anthropic-subscription/session-binding.ts";
import {
	answeredPromptRecord,
	newPromptRecord,
	nextPromptRecord,
	withGoneToolsNotice,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-prompt-record.ts";
import {
	type ContinuityBinding,
	forgetBinding,
	getBinding,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getOrCreateSession,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { createSessionTurnAttempt } from "../../src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts";
import { installScriptedSdk, resetScriptedSdk } from "../helpers/anthropic-subscription-scripted-sdk.ts";

const SESSION_ID = "prompt-record";
const options: Options = { cwd: tmpdir(), systemPrompt: "prompt" };

async function notice(record: ReturnType<typeof newPromptRecord>): Promise<string | undefined> {
	const hook = withGoneToolsNotice(options, record, false).hooks?.UserPromptSubmit?.[0]?.hooks[0];
	const output = await hook?.({} as never, undefined, { signal: new AbortController().signal });
	return JSON.stringify(output);
}

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	resetScriptedSdk();
});

describe("the record Claude Code keeps of a conversation's tools", () => {
	it("tells the model again that a tool is gone until a turn that says so is answered", async () => {
		const removed = nextPromptRecord(newPromptRecord(options, { kept: "1", gone: "1" }), false, { kept: "1" });
		const retried = nextPromptRecord(removed, false, { kept: "1" });

		expect(await notice(removed)).toContain("no longer available. Do not call them: gone");
		expect(await notice(retried)).toContain("no longer available. Do not call them: gone");
		expect(await notice(nextPromptRecord(answeredPromptRecord(retried), false, { kept: "1" }))).toBeUndefined();
	});

	it("tells the model that a tool is back also after a changed prompt turned the record off", async () => {
		const removed = nextPromptRecord(newPromptRecord(options, { kept: "1", gone: "1" }), false, { kept: "1" });
		const off = nextPromptRecord(answeredPromptRecord(removed), true, { kept: "1" });
		const returned = nextPromptRecord(answeredPromptRecord(off), false, { kept: "1", gone: "1" });

		expect(returned?.inUse).toBe(false);
		expect(await notice(off)).toBeUndefined();
		expect(await notice(returned)).toContain("available again: gone");
	});

	it("stores what the committed answer's turn told, also before that turn counts as answered", async () => {
		const removed = nextPromptRecord(newPromptRecord(options, { kept: "1", gone: "1" }), false, { kept: "1" });
		const entry = {
			sdkSessionId: "sdk",
			accountName: "account",
			modelId: "claude-test",
			systemPromptHash: "p",
			toolsetHash: "t",
			promptRecord: removed,
			assistantUuidByIndex: new Map([[1, "assistant"]]),
		};
		const anchor = { sessionPath: "/s", sessionId: SESSION_ID, markerEntryId: "m", assistantContentHash: "a" };
		const { promptRecord } = storedBindingFromEntry(entry, ["hash"], anchor);

		expect(await notice(nextPromptRecord(promptRecord, false, { kept: "1" }))).toBeUndefined();
		const returned = nextPromptRecord(promptRecord, false, { kept: "1", gone: "1" });
		expect(await notice(returned)).toContain("available again: gone");
	});

	// The next request goes back to the account that served the session, on the transcript the failed attempt wrote to.
	it("keeps a tool that an unanswered attempt on another account announced in the same transcript", () => {
		installScriptedSdk(() => []);
		const before = newPromptRecord(options, { first: "1" });
		const session = { sdkSessionId: "shared", modelId: "claude-test", systemPromptHash: "p", toolsetHash: "t" };
		const entry = getOrCreateSession({
			...session,
			senpiSessionId: SESSION_ID,
			accountName: "other",
			promptRecord: nextPromptRecord(before, false, { first: "1", added: "1" }),
			options,
			resume: { sdkSessionId: "shared" },
		});
		const served: ContinuityBinding = {
			...session,
			senpiSessionId: SESSION_ID,
			accountName: "served",
			sentCount: 1,
			sentHashes: ["hash"],
			lastAssistantUuid: "assistant",
			promptRecord: before,
		};
		const message = { role: "user", content: "second" } as SDKUserMessage["message"];
		createSessionTurnAttempt(entry, message, ["hash", "next"], undefined, { emit: () => {} }, served).discard();

		expect(getBinding(SESSION_ID)).toMatchObject({
			accountName: "served",
			promptRecord: { announcedTools: { added: "1" } },
		});
	});
});
