import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_SDK_OAUTH_API_ID } from "../../../src/core/extensions/builtin/anthropic-subscription/api-id.ts";
import {
	BINDING_ENTRY_TYPE,
	BINDING_MARKER,
	bindingFromStoredBranch,
	storedBindingFromBinding,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-binding.ts";
import {
	canonicalSessionPath,
	readStoredBinding,
	writeStoredBinding,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-binding-store.ts";
import { assistantContentHash } from "../../../src/core/extensions/builtin/anthropic-subscription/session-commit-boundary.ts";
import {
	forgetBinding,
	getBinding,
	keepBindingThenClose,
	rememberBinding,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import { closeSession } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import {
	sentMessageHashes,
	sentMessages,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-sync.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { toBuiltinProviderContext } from "../../../src/core/extensions/builtin/provider-context.ts";
import {
	blocks,
	claudeCodeExecutable,
	cleanupLanes,
	lane,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";
import { createHarness, getMessageText } from "../harness.ts";

// senpi#9761: since senpi#9641 every query told Claude Code to ignore its record of the conversation's first prompt and
// tools. The record is also what lets it announce an added tool at the end of the conversation, so without it each added
// or removed tool changed the tool list in front of the messages, and the whole conversation was written again.

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-4-5";
const SDK_PREFIX = "mcp__custom-tools__";

type SentTool = { name: string; description?: string; defer_loading?: boolean };

const argument = (text: string) => `argument_${text}`;
const tool = (name: string, text = "v1"): Tool => ({
	name,
	description: `${name} description ${text}`,
	parameters: Type.Object({ [argument(text)]: Type.Optional(Type.String()) }),
});

const sentTools = (request: WireRequest) => request.tools as SentTool[];
const sentTool = (request: WireRequest, name: string) => sentTools(request).find((sent) => sent.name === name);
const uncached = (value: unknown) => JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item));
/** What the prompt cache compares in front of the messages. A deferred tool is not part of it. */
const front = (request: WireRequest) => [
	uncached(sentTools(request).filter((sent) => sent.defer_loading !== true)),
	uncached(
		(request.system as { text: string }[]).filter(({ text }) => !text.startsWith("x-anthropic-billing-header")),
	),
];
const messageTexts = (request: WireRequest) =>
	request.messages.map((message) => uncached([message.role, blocks(message)]));

const toldOfSecond = (request: WireRequest) =>
	messageTexts(request).flatMap((text) => [
		...(text.includes(`Do not call them: ${SDK_PREFIX}second`) ? ["gone"] : []),
		...(text.includes(`available again: ${SDK_PREFIX}second`) ? ["back"] : []),
	]);

async function conversation(sessionId: string, provider: Record<string, unknown> = {}) {
	const { requests, send, cwd, claudeConfigDir } = await lane(provider, { gatedMarker: "off", modelId: OPUS });
	// The check of a restored transcript runs in this process, not in Claude Code.
	vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);
	const messages: Message[] = [];
	let prompts = 0;
	const turn = async (tools: Tool[], systemPrompt = "Rule one.", modelId = OPUS): Promise<WireRequest> => {
		messages.push({ role: "user", content: `U${prompts++}`, timestamp: messages.length + 1 });
		const answer = await send({ systemPrompt, messages: [...messages], tools }, sessionId, modelId);
		expect(answer.errorMessage).toBeUndefined();
		messages.push(answer);
		return requests.at(-1) as WireRequest;
	};
	/** What a new senpi process has: the binding it reads from the session's file. */
	const restart = async (): Promise<void> => {
		keepBindingThenClose(sessionId, "test_restart");
		const answer = messages.at(-1) as AssistantMessage;
		mkdirSync(join(cwd, "sessions"), { recursive: true });
		const file = join(cwd, "sessions", "session.jsonl");
		writeFileSync(file, "");
		const anchor = {
			sessionPath: canonicalSessionPath(file),
			sessionId,
			markerEntryId: "marker",
			assistantContentHash: assistantContentHash(answer),
		};
		const binding = getBinding(sessionId);
		const record =
			binding && storedBindingFromBinding(binding, sentMessageHashes(sentMessages({ messages })), anchor);
		if (record === undefined) throw new Error("the session has no binding to store");
		await writeStoredBinding(file, record);
		const stored = await readStoredBinding(file);
		const restored =
			stored &&
			bindingFromStoredBranch(
				[
					{ id: "marker", type: "custom", customType: BINDING_ENTRY_TYPE, data: BINDING_MARKER },
					{ id: "answer", type: "message", message: answer },
				],
				stored,
			);
		if (restored === undefined) throw new Error("the stored binding was refused");
		rememberBinding(restored);
	};
	/** The user goes back to before the last prompt. */
	const rewind = () => messages.splice(-2);
	return { turn, restart, rewind };
}

afterEach(async () => {
	await cleanupLanes();
	vi.unstubAllEnvs();
});

describe.runIf(claudeCodeExecutable !== undefined)("tools that change during a Claude Code conversation", () => {
	it("keep the cached conversation when they are added, removed and come back", async () => {
		const { turn, restart } = await conversation("tool-changes");
		const [first, second, added, later] = ["first", "second", "added", "later"].map((name) => tool(name));
		const sent = [await turn([first, second]), await turn([first, second, added]), await turn([first, added])];
		await restart();
		sent.push(await turn([first, added]), await turn([first, second, added, later]));

		for (const [index, request] of sent.slice(1).entries()) {
			const before = sent[index] as WireRequest;
			expect(front(request)).toEqual(front(before));
			expect(messageTexts(request).slice(0, before.messages.length)).toEqual(messageTexts(before));
		}
		expect(sentTool(sent[1] as WireRequest, `${SDK_PREFIX}added`)?.description).toBe(added.description);
		expect(sentTool(sent[4] as WireRequest, `${SDK_PREFIX}later`)?.description).toBe(later.description);
		// The list still has the removed tool, so the model is told once that it is gone and once that it is back.
		expect(sent.map(toldOfSecond)).toEqual([[], [], ["gone"], ["gone"], ["gone", "back"]]);
	});

	it("are told again after the user goes back to before the turn that told it", async () => {
		const { turn, rewind } = await conversation("rewound");
		const [first, second] = [tool("first"), tool("second")];
		await turn([first, second]);
		await turn([first, second]);
		await turn([first]);
		rewind();
		expect(toldOfSecond(await turn([first]))).toEqual(["gone"]);
		await turn([first, second]);
		rewind();
		expect(toldOfSecond(await turn([first, second]))).toEqual(["gone", "back"]);
	});

	const changes = [
		["the system prompt", [tool("first"), tool("added")], "Rule two."],
		["a tool of the first request", [tool("first", "v2"), tool("added")], "Rule one."],
		["a tool added later", [tool("first"), tool("added", "v2")], "Rule one."],
	] as const;
	it.each(changes.flatMap((change) => [[...change, "live"] as const, [...change, "restarted"] as const]))(
		"send the new text of %s",
		async (label, tools, rule, session) => {
			const { turn, restart } = await conversation(`changed-text-${label}-${session}`);
			await turn([tool("first")]);
			await turn([tool("first"), tool("added")]);
			if (session === "restarted") await restart();
			const sent = [await turn([...tools], rule)];
			// The record still holds the old text, so a later query must not read it again.
			await restart();
			sent.push(await turn([...tools], rule), await turn([...tools, tool("later")], rule));

			for (const request of sent) {
				expect(uncached(request.system)).toContain(rule);
				for (const { name, description } of tools) {
					const definition = uncached(sentTools(request).filter((item) => item.name === SDK_PREFIX + name));
					expect(definition).toContain(description);
					expect(definition).toContain(argument(description.slice(-2)));
				}
				expect(request.messages.length).toBeGreaterThan(sent[0] === request ? 4 : 6);
			}
		},
	);

	// Claude Code writes the text of its built-in tools and its preset prompt itself, a different one for each model.
	it.each([
		["tool text", { systemPromptMode: "full" }, [tool("bash"), tool("first")]],
		// Without setting sources, as on an account senpi manages: those alone would turn the record off.
		["preset prompt", { systemPromptMode: "preset-append", settingSources: [] }, [tool("first")]],
	] as const)("send Claude Code's own %s for the model that runs", async (label, provider, tools) => {
		const { turn } = await conversation(`own-text-${label}`, provider);
		await turn([...tools]);
		const switched = await turn([...tools], undefined, SONNET);
		const fresh = await conversation(`own-text-fresh-${label}`, provider);

		expect(front(switched)).toEqual(front(await fresh.turn([...tools], undefined, SONNET)));
	});

	it("do not run after they were removed, although the sent list still has them", async () => {
		const call = (id: string) => ({ id, name: `${SDK_PREFIX}once`, input: {} });
		const { requests, claudeModel, cwd } = await lane(
			{},
			{ gatedMarker: "off", modelId: OPUS, toolCalls: [call("toolu_1"), call("toolu_2")] },
		);
		let runs = 0;
		const harness = await createHarness({
			api: CLAUDE_SDK_OAUTH_API_ID,
			provider: claudeModel.provider,
			models: [{ id: OPUS, contextWindow: 200_000 }],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						...tool("once"),
						label: "once",
						execute: async () => {
							runs++;
							pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "once"));
							return { content: [{ type: "text", text: "ran" }], details: undefined };
						},
					});
				},
			],
		});
		const sessionId = harness.sessionManager.getSessionId();
		harness.agent.sessionId = sessionId;
		harness.agent.streamFunction = (_model, context, options) =>
			streamAnthropicSubscription(claudeModel, toBuiltinProviderContext(context), { ...options, cwd });

		await harness.session.prompt("call the tool twice");
		closeSession(sessionId, "test_cleanup");
		forgetBinding(sessionId);
		harness.cleanup();

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map(getMessageText)).toEqual(["ran", expect.stringContaining("not found")]);
		expect(runs).toBe(1);
		expect(sentTool(requests[1] as WireRequest, `${SDK_PREFIX}once`)).toBeDefined();
	});
});
