import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	contentText,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentTools,
	type Message,
	type SimpleStreamOptions,
	type TranscriptContext,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../../src/core/extensions/builtin/compaction/index.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { elideOldImages, IMAGE_ELISION_PLACEHOLDER } from "../../../src/core/messages.ts";
import { summarizationTotalBudgetMs } from "../../../src/core/compaction/stream-watchdog.ts";
import { SESSION_CONTEXT_ENTRY_ID } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

type Request = { context: TranscriptContext; options: SimpleStreamOptions | undefined };

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	handlersMutate = false;
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A short message senpi adds between turns; the summary's own source messages do not carry it. */
const noticeExtension: ExtensionFactory = (pi) => {
	pi.on(
		"context",
		async (event) => {
			contextPasses.push(event.source);
			passedIds.push(event.messages.map((message) => Reflect.get(message, SESSION_CONTEXT_ENTRY_ID)));
			if (event.source === "projection") await holdProjection();
		},
		{ mutatesMessages: handlersMutate },
	);
	pi.on("before_agent_start", (_event, ctx) => {
		askOnTop = async (question, maxTokens) => await ctx.streamConversationFork?.(question, { maxTokens });
		return { message: { customType: "notice", content: "Reply in the language of the user.", display: false } };
	});
};

let contextPasses: (string | undefined)[] = [];
let holdProjection: () => Promise<void>;
let handlersMutate = false;
let passedIds: unknown[][] = [];
let askOnTop: (question: string, maxTokens?: number) => Promise<unknown>;
const runTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: undefined }));
const lookup: AgentTool = {
	name: "lookup",
	label: "Lookup",
	description: "Look something up",
	parameters: Type.Object({ command: Type.Optional(Type.String()) }),
	execute: runTool,
};

async function openSession(api: string, keepRecentTokens = 1, summaryModel?: string) {
	runTool.mockClear();
	contextPasses = [];
	passedIds = [];
	holdProjection = async () => {};
	const harness = await createHarness({
		api,
		provider: "relay",
		models: [
			{ id: "thinker", reasoning: true, contextWindow: 200_000 },
			{ id: "summarizer", reasoning: true, contextWindow: 200_000 },
		],
		tools: [lookup, { ...lookup, name: "bash", label: "Bash" }],
		persistSession: true,
		settings: {
			compaction: {
				enabled: true,
				keepRecentTokens,
				...(summaryModel === undefined ? {} : { model: summaryModel }),
			},
		},
		extensionFactories: [noticeExtension, compactionExtension],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	harness.session.setThinkingLevel("high");
	harness.session.agent.abortServerSideFallback = true;
	const requests: Request[] = [];
	let latest: Request;
	const answer = (message: AssistantMessage) => (context: TranscriptContext, options?: SimpleStreamOptions) => {
		latest = { context: structuredClone(context), options };
		requests.push(latest);
		return message;
	};
	const ask = async (text: string, ...steps: AssistantMessage[]) => {
		harness.setResponses([...steps, fauxAssistantMessage(`answer to ${text}`)].map(answer));
		await harness.session.prompt(text);
		return latest;
	};
	const compact = async (...answers: AssistantMessage[]) => {
		const from = requests.length;
		harness.setResponses(answers.map(answer));
		await harness.session.compact();
		return requests.slice(from);
	};
	return { harness, ask, compact };
}

const summary = () => fauxAssistantMessage("<summary>\nthe summary\n</summary>");
const toolNames = (request: Request | undefined) =>
	(getCurrentTools(request?.context.messages ?? []) ?? []).map((tool) => tool.name);
const lastText = (request: Request | undefined) => {
	const last = request?.context.messages.at(-1);
	return last?.role === "user" ? contentText(last.content) : "";
};

/** Everything a provider's cache key covers before the last message: prompt, tools, effort, tool choice, messages. */
function expectRepeats(request: Request | undefined, turn: Request): void {
	expect(request?.context.messages.slice(0, turn.context.messages.length)).toEqual(turn.context.messages);
	expect(request?.options?.reasoning).toBe(turn.options?.reasoning);
	expect(request?.options?.toolChoice).toBe(turn.options?.toolChoice);
	expect(request?.options?.abortServerSideFallback).toBe(turn.options?.abortServerSideFallback);
}

describe("a compaction summary reads the conversation's prompt cache (senpi#9600)", () => {
	it.each(["openai-completions", "anthropic-messages"])(
		"asks for the first and the second summary on the turn's own request (%s)",
		async (api) => {
			const { ask, compact } = await openSession(api);
			await ask("first question");
			const turn = await ask("second question");
			expect(turn.options?.reasoning).toBe("high");
			expect(toolNames(turn)).toContain("lookup");

			const first = await compact(summary());
			expect(first).toHaveLength(1);
			expectRepeats(first[0], turn);

			await ask("third question");
			const laterTurn = await ask("fourth question");
			const second = await compact(summary());
			expect(second).toHaveLength(1);
			expectRepeats(second[0], laterTurn);
		},
	);

	it("keeps the turn's request identity when the summary has an output cap", async () => {
		const { harness, ask } = await openSession("anthropic-messages");
		const turn = await ask("Read the original conversation");
		const requested = Promise.withResolvers<Request>();
		harness.setResponses([
			(context, options) => {
				requested.resolve({ context, options });
				return summary();
			},
		]);
		await askOnTop("Summarize the conversation", 4096);
		const request = await requested.promise;
		expectRepeats(request, turn);
		expect(request.options?.maxTokens).toBe(4096);
	});

	it.each(["go on", "go on and on"])(
		"marks the kept range by an opening that begins no other message (%s)",
		async (earlier) => {
			const { harness, ask, compact } = await openSession("anthropic-messages", 25);
			await ask(earlier);
			await ask("go on");
			await ask("the last question");
			const [request] = await compact(summary());
			const entries = await harness.sessionManager.getEntries();
			const compaction = entries.find((entry) => entry.type === "compaction");
			expect(entries.find((entry) => entry.id === compaction?.firstKeptEntryId)).toMatchObject({
				message: { role: "assistant", content: [expect.objectContaining({ text: "answer to go on" })] },
			});
			expect(lastText(request)).toContain('begins with "the last question"');
		},
	);

	it("marks the kept range by the text an edited message is sent with", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages", 27);
		await ask("go on");
		await ask("go on");
		await ask("the last question");
		const edited = (await harness.sessionManager.getEntries()).findLast((entry) =>
			JSON.stringify(entry).includes("answer to go on"),
		);
		harness.sessionManager.appendContextEdit(edited?.id ?? "", { content: "reply for go on" });
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		const [request] = await compact(summary());
		expect(lastText(request)).toContain('begins with "reply for go on"');
	});

	it("marks a kept message that only calls a tool by the values of the call", async () => {
		const { ask, compact } = await openSession("anthropic-messages", 12);
		await ask("first question");
		await ask(
			"second question",
			fauxAssistantMessage([fauxToolCall("lookup", { path: "/repo/notes.txt" })], { stopReason: "toolUse" }),
		);
		const [request] = await compact(summary());
		expect(lastText(request)).toContain('the message that calls a tool with "/repo/notes.txt" in its arguments');
	});

	it.each(["cursor-agent", "cursor-cli-oauth"])(
		"refuses to ask on top of a conversation the provider continues itself (%s)",
		async (api) => {
			const { harness, ask } = await openSession(api);
			await ask("first question");
			await expect(askOnTop("a question")).rejects.toThrow("cannot fork its conversation");
			expect(harness.faux.getCallLog()).toHaveLength(1);
		},
	);

	it.each([
		["calls a tool", fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" })],
		[
			'calls a tool and ends with "stop"',
			fauxAssistantMessage([fauxText("Let me check first."), fauxToolCall("lookup", {})], { stopReason: "stop" }),
		],
		[
			"searched on the provider's side",
			fauxAssistantMessage([
				fauxText("Let me check the docs."),
				{ type: "providerNative", subtype: "server_tool_use", raw: {} },
			]),
		],
		["is empty", fauxAssistantMessage("")],
	])("drops an answer that %s, runs nothing, and asks the separate way from then on", async (_case, unusable) => {
		const { harness, ask, compact } = await openSession("openai-completions");
		await ask("first question");
		await ask("second question");
		const requests = await compact(unusable, summary());
		expect(requests).toHaveLength(2);
		expect(toolNames(requests[1])).toEqual([]);
		expect(runTool).not.toHaveBeenCalled();
		const entries = await harness.sessionManager.getEntries();
		expect(entries.find((entry) => entry.type === "compaction")).toMatchObject({
			summary: expect.stringContaining("the summary"),
		});

		await ask("third question");
		await ask("fourth question");
		const later = await compact(summary());
		expect(later).toHaveLength(1);
		expect(toolNames(later[0])).toEqual([]);
	});

	it("asks the separate way after an error, and on the conversation again the next time", async () => {
		const { ask, compact } = await openSession("openai-completions");
		await ask("first question");
		await ask("second question");
		const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" });
		const requests = await compact(failed, summary());
		expect(requests.map((request) => toolNames(request).includes("lookup"))).toEqual([true, false]);

		await ask("third question");
		const turn = await ask("fourth question");
		const later = await compact(summary());
		expect(later).toHaveLength(1);
		expectRepeats(later[0], turn);
	});

	it("stops asking on the conversation after two paid attempts in a row gave nothing", async () => {
		const { ask, compact } = await openSession("openai-completions");
		const cutOff = () =>
			fauxAssistantMessage("half an ans", { stopReason: "error", errorMessage: "the connection was lost" });
		const attempts: number[] = [];
		const round = async (...answers: AssistantMessage[]) => {
			await ask(`question ${attempts.length} a`);
			await ask(`question ${attempts.length} b`);
			const requests = await compact(...answers);
			attempts.push(requests.filter((request) => toolNames(request).includes("lookup")).length);
		};
		await round(cutOff(), summary());
		await round(summary());
		await round(cutOff(), summary());
		await round(cutOff(), summary());
		await round(summary());
		await round(summary());
		expect(attempts).toEqual([1, 1, 1, 1, 0, 0]);
	});

	it("does not count an attempt that was refused before anything was sent", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		const { agent } = harness.session;
		const stream = agent.streamFunction;
		const refuse: typeof stream = () => {
			const refused = createAssistantMessageEventStream();
			const error = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "No Claude Code session to fork",
			});
			refused.push({ type: "error", reason: "error", error });
			return refused;
		};
		for (const round of [1, 2, 3]) {
			await ask(`question ${round} a`);
			await ask(`question ${round} b`);
			agent.streamFunction = refuse;
			expect((await compact(summary())).map(toolNames)).toEqual([[]]);
			agent.streamFunction = stream;
		}
		await ask("question 4 a");
		const turn = await ask("question 4 b");
		const [request] = await compact(summary());
		expectRepeats(request, turn);
	});

	it("gives an attempt that never ends half of the time, and the separate request still answers", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		harness.settingsManager.applyOverrides({ compaction: { summarizationMaxDurationMs: 600_000 } });
		await ask("first question");
		await ask("second question");
		const { agent } = harness.session;
		const endless = createAssistantMessageEventStream();
		const asked = Promise.withResolvers<AbortSignal | undefined>();
		agent.streamFunction = (_model, _context, options) => {
			asked.resolve(options?.signal);
			return endless;
		};
		vi.useFakeTimers();
		const compacted = compact(summary());
		const signal = await asked.promise;
		const from = Date.now();
		while (!signal?.aborted && Date.now() - from < 600_000) {
			endless.push({ type: "text_delta", contentIndex: 0, delta: "more ", partial: fauxAssistantMessage("more") });
			await vi.advanceTimersByTimeAsync(10_000);
		}
		expect(Date.now() - from).toBe(summarizationTotalBudgetMs(600_000) / 2);
		const requests = await compacted;
		expect(requests.map(toolNames)).toEqual([[]]);
	});

	it("shows the question to context handlers as a projection, not as a turn", async () => {
		const { ask, compact } = await openSession("anthropic-messages");
		await ask("first question");
		await ask("second question");
		expect(contextPasses).toEqual(["agent", "agent"]);
		await compact(summary());
		expect(new Set(contextPasses.slice(2))).toEqual(new Set(["projection"]));
	});

	it("sends a thinking-only model the level its turns are raised to", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		harness.session.agent.state.model = { ...harness.session.agent.state.model, thinkingLevelMap: { off: null } };
		harness.session.agent.state.thinkingLevel = "off";
		await ask("first question");
		const turn = await ask("second question");
		expect(turn.options?.reasoning).toBeDefined();
		const [request] = await compact(summary());
		expectRepeats(request, turn);
	});

	it("ends at once when it is cancelled while an extension still prepares the messages", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages");
		await ask("first question");
		await ask("second question");
		const preparing = Promise.withResolvers<void>();
		holdProjection = () => {
			preparing.resolve();
			return new Promise<void>(() => {});
		};
		const compaction = compact();
		const outcome = expect(compaction).rejects.toThrow();
		await preparing.promise;
		harness.session.abortCompaction();
		await outcome;
	});

	it("repeats what the turn's request shortens in its last step", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages");
		const { agent } = harness.session;
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) => {
			const seen = new Set<string>();
			return (await convert(messages)).map((message) => {
				if (message.role !== "user") return message;
				const text = contentText(message.content);
				if (seen.has(text)) return { ...message, content: "[shown above]" };
				seen.add(text);
				return message;
			});
		};
		await ask("first question");
		const turn = await ask("second question");
		expect(turn.context.messages).toContainEqual(expect.objectContaining({ content: "[shown above]" }));
		const [request] = await compact(summary());
		expectRepeats(request, turn);
	});

	it("marks the kept range by one line, because a provider lane may shorten what follows it", async () => {
		const { ask, compact } = await openSession("anthropic-messages", 28);
		await ask("first question");
		await ask("The cell finished.\nIts output follows here.");
		const [request] = await compact(summary());
		expect(lastText(request)).toContain('begins with "The cell finished.". That message');
	});

	it("does not mark the kept range by a message the request shortens", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages", 27);
		const { agent } = harness.session;
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) =>
			(await convert(messages)).map((message) =>
				message.role === "assistant" &&
				contentText(message.content.filter((block) => block.type === "text")) === "answer to go on"
					? { ...message, content: [{ type: "text", text: "[shortened]" }] }
					: message,
			);
		await ask("the first question");
		await ask("go on");
		await ask("the last question");
		const [request] = await compact(summary());
		expect(lastText(request)).toContain('begins with "the last question"');
	});

	it.each(["Partial that was cut", "answer to the task"])(
		"does not mark the kept range by an answer that was cut off and is never sent (%s)",
		async (text) => {
			const { harness, ask, compact } = await openSession("anthropic-messages", 27);
			await ask("the task");
			await ask("go on");
			await ask("go on");
			const cut = harness.sessionManager.appendMessage(fauxAssistantMessage(text, { stopReason: "aborted" }));
			await ask("the last question");
			const [request] = await compact(summary());
			const entries = await harness.sessionManager.getEntries();
			const start = entries.find((entry) => entry.type === "compaction")?.firstKeptEntryId;
			const kept = entries.slice(entries.findIndex((entry) => entry.id === start));
			expect(kept.map((entry) => entry.id)).toContain(cut);
			expect(lastText(request)).toContain('begins with "the last question"');
		},
	);

	it.each(["openai-completions", "anthropic-messages"])(
		"asks the separate way when the turn's request has lost old tool output (%s)",
		async (api) => {
			const { ask, compact } = await openSession(api);
			const fact = (turn: number) => `the value of run ${turn} is ${7_000 + turn}`;
			let turn: Request | undefined;
			for (let run = 0; run < 28; run += 1) {
				const output = `${"a line that the command printed; ".repeat(500)}\n${fact(run)}`;
				runTool.mockResolvedValueOnce({ content: [{ type: "text", text: output }], details: undefined });
				turn = await ask(
					`question ${run}`,
					fauxAssistantMessage([fauxToolCall("bash", { command: `run ${run}` })], { stopReason: "toolUse" }),
				);
			}
			expect(JSON.stringify(turn?.context.messages)).not.toContain(fact(3));
			const requests = await compact(summary());
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0]?.context.messages)).toContain(fact(3));
		},
	);

	it.each([true, false])(
		"asks on the conversation when it holds a long result (shortened before its first request: %s)",
		async (toolAdmissionEnabled) => {
			const { harness, ask, compact } = await openSession("anthropic-messages");
			harness.settingsManager.applyOverrides({ compaction: { toolAdmissionEnabled } });
			const output = "a line that the command printed; ".repeat(3_000);
			runTool.mockResolvedValueOnce({ content: [{ type: "text", text: output }], details: undefined });
			await ask("first question", fauxAssistantMessage([fauxToolCall("bash", {})], { stopReason: "toolUse" }));
			const turn = await ask("second question");
			expect(JSON.stringify(turn.context.messages).includes(output)).toBe(!toolAdmissionEnabled);
			const [request] = await compact(summary());
			expectRepeats(request, turn);
		},
	);

	it("asks the separate way when the turn's request has lost the output of a user's command", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		await ask("first question");
		harness.session.recordBashResult("cat notes.txt", {
			output: `the value in the notes is 7421\n${"a line of the notes; ".repeat(2_000)}`,
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});
		const { agent } = harness.session;
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) =>
			(await convert(messages)).filter((message) => !JSON.stringify(message.content).includes("7421"));
		await ask("second question");
		await ask("third question");
		const requests = await compact(summary());
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0]?.context.messages)).toContain("the value in the notes is 7421");
	});

	it("asks the separate way when the turn's request has replaced an old picture", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		const picture = { type: "image" as const, mimeType: "image/png", data: "cGljdHVyZQ==" };
		runTool.mockResolvedValueOnce({ content: [picture], details: undefined } as never);
		await ask("first question", fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" }));
		const { agent } = harness.session;
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) => elideOldImages(await convert(messages), { maxHistoricalImages: 0 });
		const turn = await ask("second question");
		expect(JSON.stringify(turn.context.messages)).toContain(IMAGE_ELISION_PLACEHOLDER);
		const requests = await compact(summary());
		expect(requests.map((request) => toolNames(request).includes("lookup"))).toEqual([false]);
	});

	it("asks on the conversation when the kept part begins with words typed during a long tool run", async () => {
		let clock = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => (clock += 5));
		const { harness, ask, compact } = await openSession("anthropic-messages", 12);
		await ask("첫 번째 질문은 한국어로 씁니다. 이어서 자세히 살펴봐 주세요.");
		runTool.mockImplementationOnce(async () => {
			await harness.session.steer("잠깐, 다른 파일도 함께 봐 주세요.");
			return {
				content: [{ type: "text" as const, text: "a line that the command printed; ".repeat(200) }],
				details: undefined,
			};
		});
		const turn = await ask(
			"계속해 주세요.",
			fauxAssistantMessage([fauxToolCall("bash", {})], { stopReason: "toolUse" }),
		);
		const requests = await compact(summary());
		const entries = await harness.sessionManager.getEntries();
		const start = entries.find((entry) => entry.type === "compaction")?.firstKeptEntryId;
		const kept = entries
			.slice(entries.findIndex((entry) => entry.id === start))
			.find((entry) => entry.type === "message");
		expect(JSON.stringify(kept)).toContain("잠깐, 다른 파일도");
		expect(requests).toHaveLength(1);
		expectRepeats(requests[0], turn);
	});

	it("shows context handlers the same entry ids as a turn does", async () => {
		handlersMutate = true;
		const { ask, compact } = await openSession("anthropic-messages");
		await ask("first question");
		await ask("second question");
		await compact(summary());
		await ask("third question");
		const turn = passedIds.at(-1) ?? [];
		expect(turn.some((id) => typeof id === "string")).toBe(true);
		await askOnTop("a question");
		expect(passedIds.at(-1)?.slice(0, turn.length)).toEqual(turn);
	});

	it("asks the separate way when the turn's request has lost a message that is only a picture", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		await ask("first question");
		const picture = { type: "image" as const, mimeType: "image/png", data: "cGljdHVyZQ==" };
		await harness.session.sendCustomMessage({
			customType: "picture",
			content: [picture],
			display: false,
			details: undefined,
		});
		const { agent } = harness.session;
		const convert = agent.convertToLlm;
		agent.convertToLlm = async (messages) =>
			(await convert(messages)).filter((message) => !JSON.stringify(message.content).includes(picture.data));
		await ask("second question");
		await ask("third question");
		expect((await compact(summary())).map(toolNames)).toEqual([[]]);
	});

	it.each([
		["holds the whole range", true, (sent: Message[], _at: number) => sent],
		[
			"moved a message behind the kept part",
			false,
			(sent: Message[], at: number) => [...sent.toSpliced(at, 1), sent[at]],
		],
		[
			"lost a message whose words the kept part repeats",
			false,
			(sent: Message[], at: number) => sent.toSpliced(at, 1),
		],
	])(
		"asks on the conversation only when the part before the mark is whole: the request %s",
		async (_what, whole, change) => {
			const { harness, ask, compact } = await openSession("anthropic-messages", 24);
			const { agent } = harness.session;
			const convert = agent.convertToLlm;
			agent.convertToLlm = async (messages) => {
				const sent = await convert(messages);
				const at = sent.findIndex((message) => message.role === "user" && contentText(message.content) === "go on");
				return at < 0 ? sent : change(sent, at).filter((message) => message !== undefined);
			};
			await ask("go on");
			await ask("second question");
			await ask("go on and finish the report");
			const [request] = await compact(summary());
			expect(toolNames(request)).toEqual(whole ? ["lookup", "bash"] : []);
			if (whole) expect(lastText(request)).toContain('begins with "go on and finish the report"');
		},
	);

	it("takes the text of a dropped answer out of the progress preview", async () => {
		const { harness, ask, compact } = await openSession("openai-completions");
		await ask("first question");
		await ask("second question");
		let preview = "";
		harness.session.subscribe((event) => {
			if (event.type === "compaction_progress") preview = event.text ?? preview + (event.delta ?? "");
		});
		await compact(
			fauxAssistantMessage([fauxText("Let me check first."), fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
			summary(),
		);
		expect(preview).toContain("the summary");
		expect(preview).not.toContain("Let me check first.");
	});

	it("keeps the text of a tool result when the idle session lets go of it before the request is built", async () => {
		const { harness, ask } = await openSession("anthropic-messages");
		const output = "a line of the result; ".repeat(300);
		runTool.mockResolvedValueOnce({ content: [{ type: "text", text: output }], details: undefined });
		await ask("first question", fauxAssistantMessage([fauxToolCall("lookup", {})], { stopReason: "toolUse" }));
		for (const text of ["second question", "third question", "fourth question", "fifth question"]) await ask(text);
		const { agent } = harness.session;
		const stream = agent.streamFunction;
		const prepared = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let sent = "";
		agent.streamFunction = async (model, context, options) => {
			prepared.resolve();
			await released.promise;
			sent = JSON.stringify(context.messages);
			return await stream(model, context, options);
		};
		harness.setResponses([fauxAssistantMessage("an answer")]);
		const asked = askOnTop("a question");
		await prepared.promise;
		harness.session.releaseSettledSessionMemory();
		expect(JSON.stringify(agent.state.messages)).not.toContain(output);
		released.resolve();
		await asked;
		expect(sent).toContain(output);
	});

	it("keeps asking a separately configured summary model for the whole summary", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages", 1, "relay/summarizer");
		await ask("first question");
		await ask("second question");
		await compact(summary());
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["thinker", "thinker", "summarizer"]);
	});

	it("leaves no trace of the question or the answer in the conversation", async () => {
		const { harness, ask, compact } = await openSession("anthropic-messages");
		await ask("first question");
		await ask("second question");
		const messages = async () =>
			(await harness.sessionManager.getEntries()).filter((entry) => entry.type === "message").length;
		const before = await messages();
		await compact(summary());
		expect(await messages()).toBe(before);
		expect(JSON.stringify(await harness.sessionManager.getEntries())).not.toContain("RANGE OF THIS SUMMARY");
		const next = await ask("third question");
		expect(JSON.stringify(next.context.messages)).not.toContain("RANGE OF THIS SUMMARY");
		expect(
			harness.session.agent.state.messages.filter((message) => message.role === "assistant").length,
		).toBeLessThan(4);
	});
});
