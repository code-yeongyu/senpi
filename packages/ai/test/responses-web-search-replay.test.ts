import { describe, expect, it } from "vitest";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import { getModel } from "../src/compat.ts";
import { CONTEXT_PROVENANCE_FIELD, getContextProvenance } from "../src/context-provenance.ts";
import type { AssistantMessage, Context } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

describe("Responses search item replay (#3122)", () => {
	const model = getModel("chatgpt-subscription", "gpt-5.5");
	const search = {
		type: "web_search_call",
		id: "ws_replay",
		status: "completed",
		action: {
			type: "search",
			query: "official documentation",
			sources: [{ type: "url", url: "https://example.com" }],
		},
	};
	const assistant: AssistantMessage = {
		role: "assistant",
		provider: model.provider,
		api: model.api,
		model: model.id,
		content: [
			{ type: "providerNative", subtype: "web_search_call", raw: search },
			{ type: "text", text: "Found the docs." },
		],
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const context: Context = {
		messages: [
			{ role: "user", content: "Find the docs", timestamp: 0 },
			assistant,
			{ role: "user", content: "Use the previous result", timestamp: 2 },
		],
	};

	it("preserves completed native search output on the same model without mutating stored blocks", () => {
		const input = convertResponsesMessages(model, normalizeContext(context), new Set([model.provider]));
		expect(input).toContainEqual(search);
		expect(assistant.content[0]).toEqual({ type: "providerNative", subtype: "web_search_call", raw: search });
	});

	it("does not replay opaque native search output after changing provider or model", () => {
		for (const destination of [
			{ ...model, provider: "another-provider" },
			{ ...model, id: "another-model" },
		]) {
			const input = convertResponsesMessages(
				destination,
				normalizeContext(context),
				new Set([destination.provider]),
			);
			expect(input.some((item) => item.type === "web_search_call")).toBe(false);
		}
	});

	it("does not mutate native search raw objects across repeated provenance-sealed passes or frozen inputs (oh-my-openagent#17587)", () => {
		const rawSearch = {
			type: "web_search_call",
			id: "ws_replay_provenance",
			status: "completed",
			action: {
				type: "search",
				query: "provenance test",
				sources: [{ type: "url", url: "https://example.com" }],
			},
		};
		const sharedAssistant: AssistantMessage = {
			...assistant,
			content: [
				{ type: "providerNative", subtype: "web_search_call", raw: rawSearch },
				{ type: "text", text: "Found it." },
			],
		};

		// Two consecutive passes with distinct request-local provenance boundaries (as
		// markOpenAiRemoteReplayBoundary does on every context hook pass) must never stamp
		// __piContextProvenance onto the live raw block or fail on the second pass.
		const firstProvenance = {
			scope: "openai-remote-replay",
			compactionEntryId: "c1",
			ordinal: 0,
			expectedOrdinals: [],
		};
		const firstInput = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [Object.assign({}, sharedAssistant, { [CONTEXT_PROVENANCE_FIELD]: firstProvenance })],
			}),
			new Set([model.provider]),
			{ sealContextProvenance: true },
		);
		expect(Object.getOwnPropertyDescriptor(rawSearch, CONTEXT_PROVENANCE_FIELD)).toBeUndefined();
		expect(getContextProvenance(firstInput[0])).toBe(firstProvenance);

		const secondProvenance = {
			scope: "openai-remote-replay",
			compactionEntryId: "c1",
			ordinal: 0,
			expectedOrdinals: [],
		};
		const secondInput = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [Object.assign({}, sharedAssistant, { [CONTEXT_PROVENANCE_FIELD]: secondProvenance })],
			}),
			new Set([model.provider]),
			{ sealContextProvenance: true },
		);
		expect(Object.getOwnPropertyDescriptor(rawSearch, CONTEXT_PROVENANCE_FIELD)).toBeUndefined();
		expect(getContextProvenance(secondInput[0])).toBe(secondProvenance);

		// Frozen raw payloads must also pass cleanly.
		const frozenRaw = Object.freeze({ ...rawSearch, id: "ws_replay_frozen" });
		const frozenAssistant: AssistantMessage = {
			...assistant,
			content: [{ type: "providerNative", subtype: "web_search_call", raw: frozenRaw }],
		};
		const frozenProvenance = {
			scope: "openai-remote-replay",
			compactionEntryId: "c2",
			ordinal: 0,
			expectedOrdinals: [],
		};
		const frozenInput = convertResponsesMessages(
			model,
			normalizeContext({
				messages: [Object.assign({}, frozenAssistant, { [CONTEXT_PROVENANCE_FIELD]: frozenProvenance })],
			}),
			new Set([model.provider]),
			{ sealContextProvenance: true },
		);
		expect(getContextProvenance(frozenInput[0])).toBe(frozenProvenance);
		expect(frozenInput[0]).not.toBe(frozenRaw);
	});
});
