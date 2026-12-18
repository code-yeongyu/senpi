import { convertResponsesMessages, fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../../src/core/compaction/index.ts";
import {
	markOpenAiRemoteReplayBoundary,
	rewriteOpenAiPayloadWithRemoteCompaction,
	runOpenAiRemoteCompaction,
} from "../../src/core/extensions/builtin/compaction/openai-remote.ts";
import {
	createOpenAiRemoteCompactionHeaders,
	openAiRemoteCompactionOrigin,
} from "../../src/core/extensions/builtin/compaction/openai-remote-model.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { buildSessionContext, SessionManager } from "../../src/core/session-manager.ts";
import { OPENAI_NATIVE_LEGACY_MODEL as model } from "./openai-remote-test-models.ts";

const auth = { apiKey: "test-key", ok: true as const };
const origin = openAiRemoteCompactionOrigin(model, createOpenAiRemoteCompactionHeaders(model, auth) ?? {});

// Persist a checkpoint after, not at, the last message the server saw. A cold reader has no warm job.
async function checkpoint(boundary: "covered" | "missing" | "absent" | "edited") {
	const session = SessionManager.inMemory();
	const user = (content: string) => session.appendMessage({ role: "user", content, timestamp: 1 });
	user("first brief");
	const first = user("already compacted");
	const through = session.appendMessage({
		...fauxAssistantMessage({ type: "text", text: "old answer", textSignature: "msg_signed" }),
		provider: model.provider,
		api: model.api,
		model: model.id,
	});
	user("new instruction");
	session.appendMessage({
		...fauxAssistantMessage(""),
		api: model.api,
		model: model.id,
		provider: model.provider,
		content: [{ type: "toolCall", id: "call_one|fc_one", name: "read", arguments: {} }],
		stopReason: "toolUse",
	});
	session.appendMessage({
		role: "toolResult",
		toolName: "read",
		toolCallId: "call_one|fc_one",
		content: [{ type: "text", text: "new tool result" }],
		isError: false,
		timestamp: 3,
	});
	session.appendCompaction("checkpoint", first, 40_000, {
		schema: "senpi.compaction.openai-remote.v1",
		mode: "openai-remote-prefix",
		throughEntryId: boundary === "missing" ? "other-branch" : boundary === "absent" ? undefined : through,
		provider: model.provider,
		api: model.api,
		modelId: model.id,
		transport: "responses-v2",
		origin,
		responseId: "response",
		createdAt: 1,
		requestInputItemCount: 3,
		retainedInputItemCount: 1,
		replacementInput: [{ type: "compaction", encrypted_content: "native" }],
	});
	user("after commit");
	return session.getBranch();
}

async function replay(boundary: Parameters<typeof checkpoint>[0]) {
	const branchEntries = await checkpoint(boundary);
	const messages = markOpenAiRemoteReplayBoundary(buildSessionContext(branchEntries).messages, {
		model,
		branchEntries,
	});
	const converted = convertToLlm(messages);
	if (boundary === "edited") {
		const assistant = converted.find((message) => message.role === "assistant");
		if (!assistant) throw new Error("No covered assistant");
		assistant.content = [{ type: "text", text: "changed by later hook", textSignature: "msg_signed" }];
	}
	const input = convertResponsesMessages(model, normalizeContext({ messages: converted }), new Set(["openai"]), {
		preserveThinking: false,
	});
	return rewriteOpenAiPayloadWithRemoteCompaction({ input }, { model, branchEntries, origin });
}

it("sends the previous checkpoint and its newer tail into the next native compaction", async () => {
	const branchEntries = await checkpoint("covered");
	const preparation = prepareCompaction(branchEntries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
	if (!preparation) throw new Error("Missing second cut");
	let sent: unknown;
	await runOpenAiRemoteCompaction(
		{
			model: { ...model, compat: { supportsRemoteCompactionV2: true } },
			getSystemPrompt: () => "",
			serviceTier: undefined,
			sessionManager: { getSessionId: () => "chain" },
			modelRegistry: { getApiKeyAndHeaders: async () => auth },
			prepareProviderRequest: async (messages) => ({
				messages,
				transformPayload: async (payload) => payload,
				transformHeaders: async (headers) => headers,
			}),
		},
		{
			type: "session_before_compact",
			reason: "threshold",
			branchEntries,
			preparation,
			requestId: "second",
			willRetry: false,
			signal: new AbortController().signal,
		},
		undefined,
		{
			speculative: true,
			streamRunner: (target, _ctx, options) => ({
				result: async () => {
					sent = await options.onPayload?.({ model: target.id, input: [] }, target);
					return fauxAssistantMessage({
						type: "providerNative",
						subtype: "compaction",
						raw: { type: "compaction", encrypted_content: "second" },
					});
				},
			}),
		},
	);
	expect(sent).toMatchObject({
		input: [
			{ role: "user", content: [{ text: "first brief" }] },
			{ type: "compaction", encrypted_content: "native" },
			{ role: "user", content: [{ text: "new instruction" }] },
			{ type: "function_call", call_id: "call_one" },
			{ type: "function_call_output", call_id: "call_one", output: "new tool result" },
			{ role: "user", content: [{ text: "after commit" }] },
			{ type: "compaction_trigger" },
		],
	});
});

it("replays only the covered prefix, keeping the brief, concurrent instruction, tool pair and later prompt once", async () => {
	const user = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
	expect(await replay("covered")).toEqual({
		input: [
			user("first brief"),
			{ type: "compaction", encrypted_content: "native" },
			user("new instruction"),
			expect.objectContaining({ type: "function_call", call_id: "call_one" }),
			expect.objectContaining({ type: "function_call_output", call_id: "call_one", output: "new tool result" }),
			user("after commit"),
		],
	});
});

it.each(["missing", "absent", "edited"] as const)(
	"refuses native replay when the covered history is %s",
	async (boundary) => {
		expect(await replay(boundary)).toBeUndefined();
	},
);
