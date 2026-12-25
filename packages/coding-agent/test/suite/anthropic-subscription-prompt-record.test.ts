import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Options, SDKUserMessage } from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import {
	newPromptRecord,
	nextPromptRecord,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-prompt-record.ts";
import {
	bindingFromEntry,
	type ContinuityBinding,
	forgetBinding,
	getBinding,
	reattachSession,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getOrCreateSession,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { createSessionTurnAttempt } from "../../src/core/extensions/builtin/anthropic-subscription/session-turn-attempt.ts";
import {
	installScriptedSdk,
	resetScriptedSdk,
	type ScriptedResidentQuery,
} from "../helpers/anthropic-subscription-scripted-sdk.ts";

const SESSION_ID = "prompt-record";
const options: Options = { cwd: tmpdir(), systemPrompt: "prompt" };

/** One query of a session whose tools are `tools`, on the transcript of the query before it or on a fork of that. */
async function reattached(before: ContinuityBinding, tools: Record<string, string>, rest: { fork?: true } = {}) {
	const binding = { ...before, promptRecord: nextPromptRecord(before.promptRecord, false, tools) };
	const entry = await reattachSession({ binding, options, ...(rest.fork ? { atUuid: "assistant" } : {}) });
	const hook = queries.at(-1)?.options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
	const output = await hook?.({} as never, undefined, { signal: new AbortController().signal });
	return { notice: JSON.stringify(output), after: bindingFromEntry(entry, before.sentHashes) };
}

let queries: ScriptedResidentQuery[] = [];
const session = { sdkSessionId: "shared", modelId: "claude-test", systemPromptHash: "p", toolsetHash: "t" };
const served: ContinuityBinding = {
	...session,
	senpiSessionId: SESSION_ID,
	accountName: "served",
	sentCount: 1,
	sentHashes: ["hash"],
	lastAssistantUuid: "assistant",
	promptRecord: newPromptRecord(options, { kept: "1", gone: "1" }),
};

beforeEach(() => {
	queries = installScriptedSdk(() => []);
});

afterEach(() => {
	closeSession(SESSION_ID, "test_cleanup");
	forgetBinding(SESSION_ID);
	resetScriptedSdk();
});

describe("the record Claude Code keeps of a conversation's tools", () => {
	// No turn is answered here: an interrupted turn stays in the transcript, with what it told the model.
	it("tells the model once on a transcript that a tool is gone, and that it is back", async () => {
		const removed = await reattached(served, { kept: "1" });
		const same = await reattached(removed.after, { kept: "1" });
		const returned = await reattached(same.after, { kept: "1", gone: "1" });

		expect(removed.notice).toContain("no longer available. Do not call them: gone");
		expect(same.notice).toBeUndefined();
		expect(returned.notice).toContain("available again: gone");
	});

	it("tells it again on a fork, which may have cut off the turn that told it", async () => {
		const removed = await reattached(served, { kept: "1" });

		expect((await reattached(removed.after, { kept: "1" }, { fork: true })).notice).toContain(
			"Do not call them: gone",
		);
		expect((await reattached(removed.after, { kept: "1", gone: "1" }, { fork: true })).notice).toContain(
			"available again: gone",
		);
	});

	it("tells that a tool is back also after a changed prompt turned the record off", async () => {
		const { after } = await reattached(served, { kept: "1" });
		const off = { ...after, promptRecord: nextPromptRecord(after.promptRecord, true, { kept: "1" }) };

		expect(off.promptRecord?.inUse).toBe(false);
		expect((await reattached(off, { kept: "1" })).notice).toBeUndefined();
		expect((await reattached(off, { kept: "1", gone: "1" })).notice).toContain("available again: gone");
	});

	// The next request goes back to the account that served the session, on the transcript the failed attempt wrote to.
	it.each([
		["the same transcript", "shared", { added: "1" }],
		["a forked transcript", "forked", {}],
	])(
		"after an unanswered attempt on another account, keeps what it announced in %s",
		(_, sdkSessionId, announcedTools) => {
			const entry = getOrCreateSession({
				...session,
				senpiSessionId: SESSION_ID,
				accountName: "other",
				promptRecord: nextPromptRecord(served.promptRecord, false, { kept: "1", gone: "1", added: "1" }),
				options,
				resume: { sdkSessionId },
			});
			const message = { role: "user", content: "second" } as SDKUserMessage["message"];
			createSessionTurnAttempt(entry, message, ["hash", "next"], undefined, { emit: () => {} }, served).discard();

			const binding = getBinding(SESSION_ID);
			expect(binding?.accountName).toBe("served");
			expect(binding?.promptRecord?.announcedTools).toEqual(announcedTools);
		},
	);
});
