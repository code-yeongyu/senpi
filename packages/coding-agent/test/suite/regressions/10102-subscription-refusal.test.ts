import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import { closeSession } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { toBuiltinProviderContext } from "../../../src/core/extensions/builtin/provider-context.ts";
import {
	installScriptedSdk,
	installSingleAccountLane,
	resetScriptedSdk,
	sdkMessage,
	streamEvent,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";
import { createHarness, getAssistantTexts } from "../harness.ts";

// senpi#10102. Drive AgentSession through the resident subscription stream, replacing only the SDK process.
it("starts a fresh SDK transcript with the tool receipt after a resident refusal", async () => {
	const sessionId = "issue-10102-resident";
	const h = await createHarness({
		persistSession: true,
		settings: { retry: { policyRefusalRecovery: true } },
		provider: "anthropic-subscription",
		api: "claude-sdk-oauth",
		models: [{ id: "claude-test", contextWindow: 200_000 }],
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Inspect",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "refused-output" }], details: {} }),
			},
		],
	});
	try {
		await installSingleAccountLane();
		vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_REPLAY", "flat");
		let request = 0;
		const queries = installScriptedSdk((id, uuid) => {
			request++;
			const init = sdkMessage({ type: "system", subtype: "init", session_id: id });
			const result = {
				type: "result",
				subtype: "success",
				session_id: id,
				user_message_uuid: uuid,
				uuid: `result-${uuid}`,
			};
			if (request === 1) {
				const call = { type: "tool_use", id: "toolu_inspect", name: "mcp__custom-tools__inspect", input: {} };
				return [
					init,
					streamEvent(id, { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
					streamEvent(id, { type: "content_block_start", index: 0, content_block: call }),
					streamEvent(id, {
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: "{}" },
					}),
					streamEvent(id, { type: "content_block_stop", index: 0 }),
					streamEvent(id, {
						type: "message_delta",
						delta: { stop_reason: "tool_use" },
						usage: { output_tokens: 5 },
					}),
					sdkMessage({
						type: "assistant",
						message: { role: "assistant", content: [call] },
						parent_tool_use_id: null,
						uuid: "call",
						session_id: id,
					}),
					sdkMessage({ ...result, result: "", stop_reason: "tool_use" }),
				];
			}
			if (request === 2)
				return [
					sdkMessage({
						type: "system",
						subtype: "model_refusal_no_fallback",
						session_id: id,
						uuid: "refusal",
						refused_user_message_uuid: uuid,
						content: "Provider policy",
						api_refusal_explanation: "Provider policy",
					}),
				];
			return [init, sdkMessage({ ...result, result: "finished" })];
		});
		h.agent.streamFunction = (model, context, options) =>
			streamAnthropicSubscription(model, toBuiltinProviderContext(context), {
				...options,
				sessionId,
				streamKind: "main",
				cwd: h.tempDir,
			});
		await h.session.prompt("inspect the fixture");
		await h.session.waitForIdle();
		expect(queries).toHaveLength(2);
		expect(queries[0].submitted).toHaveLength(2);
		expect(JSON.stringify(queries[0].submitted[1].message.content)).toContain("refused-output");
		expect(queries[1].options?.resume).toBeUndefined();
		const clean = JSON.stringify(queries[1].submitted[0].message.content);
		expect(clean).toContain("inspect the fixture");
		expect(clean).toContain("The tool ran. Its result was removed");
		expect(clean).not.toContain("refused-output");
		expect(getAssistantTexts(h).at(-1)).toBe("finished");
	} finally {
		closeSession(sessionId, "test_cleanup");
		forgetBinding(sessionId);
		resetScriptedSdk();
		vi.unstubAllEnvs();
		h.cleanup();
	}
});
