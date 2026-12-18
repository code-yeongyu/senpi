import { convertResponsesMessages, fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { type CompactionResult } from "../../src/core/compaction/index.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { markOpenAiRemoteReplayBoundary } from "../../src/core/extensions/builtin/compaction/openai-remote.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { buildSessionContext } from "../../src/core/session-manager.ts";
import { createBeforeAgentStartEvent, createBlockingContext } from "../helpers/blocking-compaction-harness.ts";
import { createInMemoryModelRegistry } from "../model-runtime-test-utils.ts";

// The catalogue model is a backend model. Only the credential selects the public Responses route.
it("prepares and replays a native checkpoint through the session's Sign in with ChatGPT transport", async () => {
	const provider = "chatgpt-subscription";
	const registry = await createInMemoryModelRegistry(
		AuthStorage.inMemory({
			[provider]: {
				type: "oauth",
				access: "synthetic-access",
				refresh: "synthetic-refresh",
				expires: 4_102_444_800_000,
				route: "siwc",
				issuer: "https://auth.openai.com",
				subject: "fixture",
				clientId: "oaiapp_fixture",
				scopes: ["chatgpt.tokens.use.direct"],
			},
		}),
	);
	const model = registry.modelRuntime.getModel(provider, "gpt-6.3-astra");
	if (!model) throw new Error("Missing subscription model");
	const { model: wireModel } = await registry.modelRuntime.prepareSimpleRequest(model);
	expect(wireModel).toMatchObject({ api: "openai-responses", compat: { siwc: true } });
	const harness = createBlockingContext({ model, usageTokens: 0 });
	try {
		let tokens = 460_000;
		const ctx = {
			...harness.ctx,
			modelRegistry: registry,
			getContextUsage: () => ({ tokens, contextWindow: 600_000, percent: tokens / 6000 }),
			applyCompaction: async (result: CompactionResult) => {
				harness.sessionManager.appendCompaction(
					result.summary,
					result.firstKeptEntryId,
					result.tokensBefore,
					result.details,
				);
				return { applied: true, reason: "ok" } as const;
			},
		};
		const settled = Promise.withResolvers<void>();
		const requests: string[] = [];
		const native = { type: "compaction", encrypted_content: "checkpoint" };
		const extension = await loadExtensionFromFactory(
			(pi) =>
				compactionExtension(pi, {
					onSpeculativeJobSettled: settled.resolve,
					streamRunner: (target) => {
						requests.push(`${target.api} ${target.baseUrl}`);
						return {
							result: async () =>
								fauxAssistantMessage({ type: "providerNative", subtype: "compaction", raw: native }),
						};
					},
				}),
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"<builtin:compaction>",
		);
		const prompt = extension.handlers.get("before_agent_start")?.[0];
		const send = extension.handlers.get("before_provider_request")?.[0];
		if (!prompt || !send) throw new Error("Missing compaction handler");
		await prompt(createBeforeAgentStartEvent(), ctx);
		await settled.promise;
		expect(requests).toEqual(["openai-responses https://api.openai.com/v1"]);
		harness.sessionManager.appendMessage({ role: "user", content: "new message", timestamp: 4 });
		tokens = 490_000;
		await prompt(createBeforeAgentStartEvent(), ctx);
		const branchEntries = await harness.sessionManager.getBranch();
		const messages = markOpenAiRemoteReplayBoundary(buildSessionContext(branchEntries).messages, {
			model,
			branchEntries,
		});
		const input = convertResponsesMessages(
			wireModel,
			normalizeContext({ messages: convertToLlm(messages) }),
			new Set([provider]),
		);
		const replay = await send({ type: "before_provider_request", model: wireModel, payload: { input } }, ctx);
		expect(replay).toMatchObject({
			input: [
				{ role: "user", content: [{ text: "Summarize old context" }] },
				native,
				{ role: "user", content: [{ text: "new message" }] },
			],
		});
		expect(requests).toHaveLength(1);
	} finally {
		harness.registration.unregister();
	}
});
