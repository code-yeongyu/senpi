/**
 * senpi#10247: after the user stops a turn, the next request must say so. The stopped answer is left out of every
 * request, so without a note the model reads the stopped question and the new one as two open questions.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createEnvironmentContextMessage } from "../../../src/core/environment-context.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { stopResumeDirective } from "../../../src/core/stop-resume-directive.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

const STOPPED = /The user stopped/;
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

async function open(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

const conversationOf = (messages: readonly Message[]): Message[] =>
	structuredClone(messages.filter((message) => message.role !== "system"));

/** A response that sends nothing until its request is aborted; `requested` settles once the request is out. */
function silentResponse(requests: Message[][]): { step: FauxResponseStep; requested: Promise<void> } {
	const requested = Promise.withResolvers<void>();
	return {
		requested: requested.promise,
		step: async (context, options) => {
			requests.push(conversationOf(context.messages));
			const aborted = new Promise<void>((resolve) =>
				options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			requested.resolve();
			await aborted;
			return fauxAssistantMessage("too late");
		},
	};
}

function answering(requests: Message[][], text = "answer"): FauxResponseStep {
	return (context) => {
		requests.push(conversationOf(context.messages));
		return fauxAssistantMessage(text);
	};
}

function textsOf(message: Message | undefined): string[] {
	if (message === undefined) return [];
	if (typeof message.content === "string") return [message.content];
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
}

const allTexts = (request: Message[] | undefined): string[] => (request ?? []).flatMap(textsOf);

describe("the request after a user stop", () => {
	it("tells the model that the question before it was stopped, and keeps the sent question as it was", async () => {
		const harness = await open();
		const requests: Message[][] = [];
		const silent = silentResponse(requests);
		harness.setResponses([silent.step, answering(requests), answering(requests)]);

		const stopped = harness.session.prompt("write a book");
		await silent.requested;
		await harness.session.abort({ goesOn: true });
		await stopped.catch(() => undefined);
		await harness.session.prompt("after the stop");
		await harness.session.prompt("one more");

		const [first, second, third] = requests;
		expect(second?.slice(0, first?.length)).toEqual(first);
		expect(textsOf(second?.at(-1))).toEqual([expect.stringMatching(STOPPED), "after the stop"]);
		// Append-only: the note stays where it was sent and is not repeated for the next question.
		expect(third?.slice(0, second?.length)).toEqual(second);
		expect(textsOf(third?.at(-1))).toEqual(["one more"]);
	});

	it("says so after an answer that was stopped halfway, also when the session is opened again", async () => {
		const harness = await open({ persistSession: true, fauxStreamOptions: { tokensPerSecond: 1 } });
		harness.setResponses([fauxAssistantMessage("a long answer that is still streaming ".repeat(20))]);
		const streaming = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type !== "message_update") return;
				unsubscribe();
				resolve();
			});
		});
		const stopped = harness.session.prompt("write a book");
		await streaming;
		await harness.session.stop();
		await stopped.catch(() => undefined);

		const reopened = (await harness.sessionManager.buildSessionContext()).messages;
		const asked: AgentMessage = { role: "user", content: "after the stop", timestamp: Date.now() };
		const environment = createEnvironmentContextMessage({ cwd: "/work", currentDate: "2027-01-02" });
		const request = convertToLlm([...reopened, environment, asked]);
		expect(request.map((message) => message.role)).toEqual(["user", "user"]);
		expect(textsOf(request.at(-1))).toEqual([environment.content, expect.stringMatching(STOPPED), "after the stop"]);

		// A Resume takes the stop back: its own text asks to continue, so the note must not contradict it.
		const resume = { role: "custom" as const, ...stopResumeDirective(), timestamp: Date.now() };
		const resumed = convertToLlm([...reopened, resume, asked]);
		expect(resumed.slice(1).map(textsOf)).toEqual([[resume.content], ["after the stop"]]);
	});

	it("leaves no tool result without its call when the stop cut a turn that had used tools", async () => {
		const tool: AgentTool = {
			name: "look",
			label: "look",
			description: "look",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "seen" }], details: undefined }),
		};
		const harness = await open({ tools: [tool], initialActiveToolNames: ["look"] });
		const requests: Message[][] = [];
		const silent = silentResponse(requests);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("look", {}, { id: "call-1" }), { stopReason: "toolUse" }),
			silent.step,
			answering(requests),
		]);
		const stopped = harness.session.prompt("look around");
		await silent.requested;
		await harness.session.abort({ goesOn: true });
		await stopped.catch(() => undefined);
		await harness.session.prompt("after the stop");

		const request = requests[1];
		expect(request?.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(textsOf(request?.at(-1))).toEqual([expect.stringMatching(STOPPED), "after the stop"]);
	});
});

describe("the request after a stop that came while a tool was running", () => {
	/** A tool that runs until its call is aborted, then fails or, as some tools do, answers normally. */
	const runningTool = (onAbort: "fails" | "answers") => {
		const started = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "wait",
			description: "wait",
			parameters: Type.Object({}),
			execute: async (_id, _args, signal) => {
				const aborted = new Promise<void>((resolve) =>
					signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				started.resolve();
				await aborted;
				if (onAbort === "fails") throw new Error("aborted");
				return { content: [{ type: "text", text: "partial output" }], details: undefined };
			},
		};
		return { tool, started: started.promise };
	};

	it.each(["fails", "answers"] as const)("names the stopped turn once when the tool %s", async (onAbort) => {
		const { tool, started } = runningTool(onAbort);
		const harness = await open({ tools: [tool], initialActiveToolNames: ["wait"] });
		const requests: Message[][] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "call-1" }), { stopReason: "toolUse" }),
			answering(requests),
			answering(requests),
		]);
		const stopped = harness.session.prompt("wait for it");
		await started;
		await harness.session.abort({ goesOn: true });
		await stopped.catch(() => undefined);
		await harness.session.prompt("what is 19 times 7?");
		await harness.session.prompt("one more");

		const [second, third] = requests;
		expect(second?.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(textsOf(second?.at(-1))).toEqual([expect.stringMatching(STOPPED), "what is 19 times 7?"]);
		expect(third?.slice(0, second?.length)).toEqual(second);
		expect(textsOf(third?.at(-1))).toEqual(["one more"]);
	});

	it("names it in front of the input that was queued behind the stopped run", async () => {
		const { tool, started } = runningTool("fails");
		const harness = await open({ tools: [tool], initialActiveToolNames: ["wait"] });
		const requests: Message[][] = [];
		const answered = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "call-1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(conversationOf(context.messages));
				answered.resolve();
				return fauxAssistantMessage("answer");
			},
		]);
		const stopped = harness.session.prompt("wait for it");
		await started;
		await harness.session.followUp("queued question");
		await harness.session.abort({ goesOn: true, keepQueued: true });
		await stopped.catch(() => undefined);
		await answered.promise;
		await harness.session.waitForIdle();
		expect(requests[0]?.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(textsOf(requests[0]?.at(-1))).toEqual([expect.stringMatching(STOPPED), "queued question"]);
	});

	it("names a stop that came between the tool's result and the next request, also after a reopen", async () => {
		const tool: AgentTool = {
			name: "look",
			label: "look",
			description: "look",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "seen" }], details: undefined }),
		};
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await open({
			persistSession: true,
			tools: [tool],
			initialActiveToolNames: ["look"],
			prepareNextTurnWithContext: async () => {
				preparing.resolve();
				await release.promise;
				return undefined;
			},
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("look", {}, { id: "call-1" }), { stopReason: "toolUse" }),
		]);
		const stopped = harness.session.prompt("look around");
		await preparing.promise;
		const aborting = harness.session.abort({ goesOn: true });
		release.resolve();
		await aborting;
		await stopped.catch(() => undefined);

		const { messages } = await harness.sessionManager.buildSessionContext();
		const request = convertToLlm([...messages, { role: "user", content: "later", timestamp: Date.now() }]);
		expect(request.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(textsOf(request.at(-1))).toEqual([expect.stringMatching(STOPPED), "later"]);
	});

	it("says nothing when the host shut down while the tool ran", async () => {
		const { tool, started } = runningTool("fails");
		const harness = await open({ tools: [tool], initialActiveToolNames: ["wait"] });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "call-1" }), { stopReason: "toolUse" }),
		]);
		const ended = harness.session.prompt("wait for it");
		await started;
		await harness.session.abort({ cause: { kind: "host_shutdown" } });
		await ended.catch(() => undefined);
		const { messages } = await harness.sessionManager.buildSessionContext();
		const request = convertToLlm([...messages, { role: "user", content: "later", timestamp: Date.now() }]);
		expect(textsOf(request.at(-1))).toEqual(["later"]);
	});
});

describe("a turn no person stopped is sent as before", () => {
	it.each([
		["the host shut down", { cause: { kind: "host_shutdown" } }],
		["the session was closed", { closing: true }],
		["another session replaced it", { cause: { kind: "session_replaced", reason: "new" } }],
	] as const)("%s", async (_name, options) => {
		const harness = await open();
		const requests: Message[][] = [];
		const silent = silentResponse(requests);
		harness.setResponses([silent.step]);
		const ended = harness.session.prompt("write a book");
		await silent.requested;
		await harness.session.abort(options);
		await ended.catch(() => undefined);

		const { messages } = await harness.sessionManager.buildSessionContext();
		const request = convertToLlm([...messages, { role: "user", content: "later", timestamp: Date.now() }]);
		expect(allTexts(request)).toEqual(["write a book", "later"]);
	});

	it("the provider failed", async () => {
		const harness = await open({ settings: { retry: { enabled: false } } });
		const requests: Message[][] = [];
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" }),
			answering(requests),
		]);
		await harness.session.prompt("write a book").catch(() => undefined);
		await harness.session.prompt("later");
		expect(allTexts(requests[0])).toEqual(["write a book", "later"]);
	});
});
