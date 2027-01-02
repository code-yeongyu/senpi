import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { prepareBranchEntries } from "../../../src/core/compaction/branch-summarization.ts";
import { REFUSED_TOOL_RESULT } from "../../../src/core/refused-tool-result.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

// senpi#10102. Inspect the requests themselves, including the next request after a refusal.
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

const refused = fauxAssistantMessage("", {
	stopReason: "error",
	stopDetails: { type: "refusal" },
	errorMessage: "Provider policy",
});
const answered = fauxAssistantMessage("finished");
const marker = "refusal-marker";
type Step = Parameters<Harness["setResponses"]>[0][number];
const classify: Step = (context) =>
	context.messages.some((m) => getMessageText(m).includes(marker)) ? refused : answered;

async function setup(options: HarnessOptions = {}) {
	const h = await createHarness({
		persistSession: true,
		...options,
		settings: { ...options.settings, retry: { policyRefusalRecovery: true, ...options.settings?.retry } },
	});
	harnesses.push(h);
	return h;
}

function calls(h: Harness) {
	return h.faux.getCallLog().map((c) => ({
		model: c.modelId,
		text: c.context.messages.map(getMessageText).join("\n"),
	}));
}

function notices(h: Harness) {
	return h
		.eventsOfType("message_start")
		.flatMap(({ message }) => (message.role === "custom" && message.display ? [getMessageText(message)] : []))
		.join("\n");
}

it("identifies the removed message and rests without sending it to the title generator", async () => {
	const h = await setup({ autoTitleSessions: true });
	h.setResponses([classify, classify]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(1);
	const entry = (await h.sessionManager.getEntries()).find((e) => e.type === "message" && e.message.role === "user");
	if (!entry) throw new Error("Missing input");
	expect(notices(h)).toContain(entry.id);
	expect(notices(h)).toContain("faux/faux-1");
	expect(notices(h)).not.toContain(marker);
	await h.session.prompt("new question", { sessionTitlePrompt: false });
	expect(calls(h)[1]).toEqual({ model: "faux-1", text: "new question" });
});

it("starts queued work on the chosen model even when removing the refusal empties the transcript", async () => {
	const h = await setup();
	h.setResponses([
		async () => {
			await h.session.followUp("queued work");
			return refused;
		},
		classify,
	]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)[1]).toEqual({ model: "faux-1", text: "queued work" });
	expect(getAssistantTexts(h)).toEqual(["finished"]);
	expect(h.session.holds).toEqual([]);
});

it("removes a held automatic input with the prompt that released it", async () => {
	const h = await setup();
	h.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
	expect(h.session.noteAutomaticInput("review ready")).toBe(true);
	h.setResponses([classify, classify]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(1);
	expect(calls(h)[0]?.text).toContain("review ready");
	await h.session.prompt("next");
	const next = calls(h)[1]?.text;
	expect(next).toMatch(/An automatic message \(entry [^)]+\) was removed\. Ask the user about it\.\nnext$/);
	expect(next).not.toContain("review ready");
	expect(next).not.toContain(marker);
	expect(h.session.pausedNoticeCount).toBe(0);
	expect(h.session.holds).toEqual([]);
});

const replacement = REFUSED_TOOL_RESULT;

it.each([
	["", undefined],
	[", also behind an extension's reminder", "a reminder"],
])("keeps proof of execution so the model does not repeat the operation%s", async (_, reminder) => {
	let executions = 0;
	const tool: AgentTool = {
		name: "inspect",
		label: "Inspect",
		description: "Read the fixture",
		parameters: Type.Object({}),
		execute: async () => {
			executions++;
			return { content: [{ type: "text", text: marker }], details: {} };
		},
	};
	const h = await setup({
		tools: [tool],
		extensionFactories: [
			(pi) => {
				if (reminder)
					pi.on("before_agent_start", () => ({
						message: { customType: "test.reminder", content: reminder, display: false },
					}));
			},
		],
	});
	const run = fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" });
	h.setResponses([
		run,
		classify,
		(context) => (context.messages.some((m) => m.role === "toolResult") ? answered : run),
		answered,
	]);
	await h.session.prompt("review the file");
	await h.session.waitForIdle();
	expect(calls(h)[1]?.text).toContain(marker);
	expect(executions).toBe(1);
	const clean = h.faux.getCallLog()[2]?.context.messages;
	expect(clean?.map(getMessageText)).toEqual(["review the file", ...(reminder ? [reminder] : []), "", replacement]);
	expect(clean?.slice(-2)).toMatchObject([
		{ role: "assistant", content: run.content },
		{ role: "toolResult", toolName: "inspect" },
	]);
	expect(notices(h)).toMatch(/tool result.*inspect/i);
	expect(notices(h)).not.toMatch(/user message/i);
	expect(getAssistantTexts(h).at(-1)).toBe("finished");
	const branch = prepareBranchEntries(await h.sessionManager.getBranch());
	expect(branch.messages.map(getMessageText)).toContain("finished");
	expect(JSON.stringify(branch.messages)).not.toContain(marker);
});

it("removes unanswered prompts together only when recovery is enabled", async () => {
	for (const enabled of [undefined, false, true]) {
		const h = await createHarness({
			persistSession: true,
			settings: enabled === undefined ? {} : { retry: { policyRefusalRecovery: enabled } },
		});
		harnesses.push(h);
		h.sessionManager.appendMessage({ role: "user", content: "unfinished task", timestamp: 1 });
		await h.session.refreshContext();
		h.setResponses([classify, classify]);
		await h.session.prompt(marker);
		await h.session.waitForIdle();
		if (enabled) {
			expect(calls(h)).toHaveLength(1);
			expect(h.session.messages.map(getMessageText)).not.toContain("unfinished task");
			expect(notices(h).match(/user message/g)).toHaveLength(2);
		} else {
			expect(calls(h)).toHaveLength(1);
			expect(notices(h)).toBe("");
			expect(h.session.messages.map(getMessageText)).toEqual(["unfinished task"]);
		}
	}
});

it("holds on a second distinct input refused with the same summary and releases held input on an answer", async () => {
	const h = await setup();
	h.sessionManager.appendCompaction(marker, null, 300);
	await h.session.refreshContext();
	h.setResponses([classify, classify, answered]);
	await h.session.prompt("newest request");
	await h.session.prompt("pending task");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(calls(h)[1]?.text).toContain(marker);
	expect(calls(h)[1]?.text).toContain("pending task");
	expect(calls(h)[1]?.text).not.toContain("newest request");
	expect(h.session.blockedByHistory).toMatchObject({
		refusals: 2,
		action: expect.stringContaining("retry.fallbackChains"),
	});
	expect(h.session.holds.map((hold) => hold.kind)).toContain("blocked_by_history");
	expect(notices(h)).toMatch(/blocked.*retry\.fallbackChains/i);
	expect(h.session.noteAutomaticInput("held update")).toBe(true);
	await h.session.prompt("back");
	await h.session.waitForIdle();
	expect(calls(h)[2]?.text).toContain("held update");
	expect(calls(h)[2]?.text).not.toMatch(/pending task|newest request/);
	expect(h.session.blockedByHistory).toBeUndefined();
	expect(h.session.pausedNoticeCount).toBe(0);
});

it("blocks the second refusal even when an automatic input has the same text, then resets on an answer", async () => {
	const h = await setup({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	h.setResponses([
		async () => {
			await h.session.followUp("same", undefined, { source: "extension" });
			return refused;
		},
		refused,
		refused,
		answered,
		async () => {
			await h.session.followUp("later work");
			return refused;
		},
		answered,
	]);
	await h.session.prompt("same");
	await h.session.waitForIdle();
	expect(h.session.blockedByHistory?.refusals).toBe(2);
	expect(notices(h)).toMatch(/blocked.*retry\.fallbackChains/i);
	const next = h.getModel("faux-2");
	if (!next) throw new Error("Missing second model");
	await h.session.setModel(next);
	expect(h.session.holds).toEqual([]);
	await h.session.prompt("still refused");
	expect(h.session.blockedByHistory).toBeDefined();
	await h.session.prompt("answer this");
	await h.session.prompt("another refusal");
	await h.session.waitForIdle();
	expect(calls(h).at(-1)?.text).toContain("later work");
	expect(h.session.holds).toEqual([]);
});

it("removes a refused monitor wake after a shell command without replaying it", async () => {
	const h = await setup();
	h.sessionManager.appendMessage({
		role: "bashExecution",
		command: "pwd",
		output: "directory",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 1,
	});
	await h.session.refreshContext();
	h.setResponses([refused, answered]);
	await h.session.sendCustomMessage(
		{ customType: "senpi-monitor:job", content: marker, display: false },
		{ triggerTurn: true },
	);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(1);
	expect(h.session.messages.map(getMessageText)).not.toContain(marker);
});

it("names both the held input and the prompt without sending either again", async () => {
	const h = await setup();
	h.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
	h.session.holdInput({ inputId: "held", revision: 1, text: "human request" });
	h.setResponses([classify, classify]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(1);
	expect(calls(h)[0]?.text).toContain("human request");
	expect(notices(h).match(/user message/g)).toHaveLength(2);
	await h.session.prompt("next");
	expect(calls(h)[1]?.text).toBe("next");
});

it("does not start a continuation after a listener disposes the session during the notice", async () => {
	const h = await setup({ settings: { compaction: { enabled: false } } });
	h.setResponses([
		async () => {
			await h.session.followUp("waiting");
			return refused;
		},
		answered,
	]);
	let disposedFromNotice = false;
	const restarted = new Promise<string>((resolve) => {
		h.session.subscribe((event) => {
			if (
				event.type !== "message_start" ||
				event.message.role !== "custom" ||
				event.message.customType !== "policy-refusal"
			)
				return;
			disposedFromNotice = true;
			h.session.dispose();
			h.agent.subscribe((next) => {
				if (next.type === "agent_start") resolve("restarted");
			});
		});
	});
	expect(await Promise.race([restarted, h.session.prompt(marker).then(() => "settled")])).toBe("settled");
	expect(disposedFromNotice).toBe(true);
	expect(calls(h)).toHaveLength(1);
});

it.each(["retry", "fallback", "compaction"])("replaces refused tool output across %s", async (route) => {
	const fallback = route === "fallback";
	let executions = 0;
	const h = await setup({
		models: [{ id: "faux-1" }, { id: "faux-2" }],
		settings: {
			retry: {
				enabled: true,
				maxRetries: fallback ? 0 : 1,
				baseDelayMs: 0,
				...(fallback ? { fallbackChains: { "faux/faux-1": ["other/faux-2"] } } : {}),
			},
		},
		extensionFactories: [
			(pi) => {
				if (route !== "compaction") return;
				pi.on("turn_end", (event) => {
					if (!event.toolResults.length) return;
					return {
						entries: [
							{ type: "compaction", summary: "review in progress", firstKeptEntryId: event.messageEntryId },
						],
					};
				});
			},
		],
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Read the fixture",
				parameters: Type.Object({}),
				execute: async () => {
					executions++;
					return { content: [{ type: "text", text: marker }], details: {} };
				},
			},
		],
	});
	if (fallback) registerFallbackModels(h, "other", ["faux-2"]);
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		classify,
		classify,
		classify,
	]);
	await h.session.prompt("review the file");
	await h.session.waitForIdle();
	await h.session.prompt("next question");
	await h.session.waitForIdle();

	const requests = calls(h);
	expect(requests[1].text).toContain(marker);
	expect(requests[2].model).toBe(fallback ? "faux-2" : "faux-1");
	expect(requests[2].text).toContain(marker);
	if (route === "compaction") expect(requests[2].text).toContain("review in progress");
	expect(requests).toHaveLength(5);
	expect(requests[3].text).not.toContain("next question");
	expect(h.session.messages.filter((m) => m.role === "assistant" && m.stopReason === "error")).toEqual([]);
	for (const request of requests.slice(3)) {
		expect(request.text).not.toContain(marker);
		expect(request.text).toContain(replacement);
	}
	expect(requests[4].text).toContain("next question");
	expect(requests[4].model).toBe("faux-1");
	expect(executions).toBe(1);
});

it("removes steering and a monitor notice that joined the refused results", async () => {
	const h: Harness = await setup({
		tools: [
			{
				name: "read",
				label: "Read",
				description: "Read after recovery",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => ({ content: [{ type: "text", text: "file contents" }], details: {} }),
			},
			{
				name: "inspect",
				label: "Inspect",
				description: "Inspect",
				parameters: Type.Object({}),
				execute: async () => {
					await h.session.sendCustomMessage(
						{ customType: "senpi-monitor:job", content: "monitor text", display: false },
						{ deliverAs: "steer", triggerTurn: true },
					);
					await h.session.steer("steering text");
					return { content: [{ type: "text", text: marker }], details: {} };
				},
			},
		],
	});
	h.session.setSteeringMode("all");
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
		classify,
		fauxAssistantMessage(fauxToolCall("read", { path: "recovered.md" }), { stopReason: "toolUse" }),
		answered,
	]);
	await h.session.prompt("keep this request");
	await h.session.waitForIdle();
	for (const text of ["monitor text", "steering text", marker]) {
		expect(calls(h)[1]?.text).toContain(text);
		expect(calls(h)[2]?.text).not.toContain(text);
	}
	expect(calls(h)[2]?.text).toContain(replacement);
	expect(calls(h)[2]?.text).toContain("keep this request");
	expect(notices(h)).toMatch(/monitor/i);
	expect(notices(h)).toMatch(/user message/i);
	const branch = prepareBranchEntries(await h.sessionManager.getBranch());
	expect(branch.fileOps.read.has("recovered.md")).toBe(true);
	expect(branch.messages.map(getMessageText)).toContain("finished");
	expect(JSON.stringify(branch.messages)).not.toMatch(/monitor text|steering text|refusal-marker/);
});

it("keeps the blocked hold when the queue makes an outage fallback revert", async () => {
	const h: Harness = await setup({
		models: [{ id: "faux-1" }, { id: "faux-2" }],
		settings: { retry: { enabled: true, maxRetries: 0, fallbackChains: { "faux/faux-1": ["other/faux-2"] } } },
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Inspect",
				parameters: Type.Object({}),
				execute: async () => {
					await h.session.steer("steering");
					return { content: [{ type: "text", text: "result" }], details: {} };
				},
			},
		],
	});
	registerFallbackModels(h, "other", ["faux-2"]);
	h.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
		refused,
		async () => {
			await h.session.followUp("queued", undefined, { source: "extension" });
			return refused;
		},
		answered,
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	expect(calls(h).map((c) => c.model)).toEqual(["faux-1", "faux-2", "faux-2", "faux-2"]);
	expect(h.session.model?.id).toBe("faux-1");
	expect(h.session.holds.map((hold) => hold.kind)).toContain("blocked_by_history");
	expect(h.session.blockedByHistory?.refusals).toBe(2);
});

// senpi#10102. Both exits leave a tool result at the end of the previous run.
it.each(["Stop", "terminate"])("does not restart work ended by %s when the next prompt is refused", async (exit) => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await setup({
		tools: [
			{
				name: "record",
				label: "Record",
				description: "Record an operation",
				parameters: Type.Object({}),
				execute: async () => {
					started.resolve();
					if (exit === "Stop") await release.promise;
					return { content: [{ type: "text", text: "recorded" }], details: {}, terminate: true };
				},
			},
		],
	});
	h.setResponses([fauxAssistantMessage(fauxToolCall("record", {}), { stopReason: "toolUse" }), classify, answered]);
	const first = h.session.prompt("first task");
	await started.promise;
	if (exit === "Stop") {
		const stopped = h.session.stop();
		release.resolve();
		await stopped;
	}
	await first;
	await h.session.waitForIdle();
	// The hidden record of the stop (senpi#10247) follows the tool result.
	const tail = h.session.messages.filter((message) => message.role !== "custom").at(-1);
	expect(tail).toMatchObject({ role: "toolResult", isError: exit === "Stop" });
	expect(getMessageText(tail)).toMatch(exit === "Stop" ? /Interrupted by the user's Stop|aborted/i : /recorded/);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(calls(h)[1].text).toContain(marker);
	// Resume's reminder stays behind the stopped tool; nothing of the refused prompt does.
	expect(h.session.messages.filter((message) => message.role !== "custom").at(-1)).toEqual(tail);
	expect(h.session.messages.map(getMessageText).join("\n")).not.toContain(marker);
	expect(notices(h)).toMatch(/user message/i);
	expect(notices(h)).not.toMatch(/tool result/i);
});

// senpi#10102. A kept steer and a monitor wake can both start a run without a fresh prompt.
it.each(["kept steering", "steering kept through Stop", "monitor notice"])(
	"leaves an interrupted tool alone when the provider refuses %s",
	async (next) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await setup({
			tools: [
				{
					name: "record",
					label: "Record",
					description: "Record an operation",
					parameters: Type.Object({}),
					execute: async () => {
						started.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "recorded" }], details: {} };
					},
				},
			],
		});
		h.setResponses([fauxAssistantMessage(fauxToolCall("record", {}), { stopReason: "toolUse" }), classify, answered]);
		const first = h.session.prompt("first task");
		await started.promise;
		const monitor = next === "monitor notice";
		if (!monitor) await h.session.steer(marker);
		const kept = next === "steering kept through Stop" ? h.session.keepPersonQueuedThroughStop() : undefined;
		const abort = kept
			? h.session.stop().finally(() => kept.release())
			: h.session.abort({ goesOn: true, keepQueued: !monitor });
		release.resolve();
		await Promise.all([first, abort]);
		await h.session.waitForIdle();
		if (monitor) {
			await h.session.sendCustomMessage(
				{ customType: "senpi-monitor:job", content: marker, display: false },
				{ triggerTurn: true },
			);
			await h.session.waitForIdle();
		}

		const result = h.eventsOfType("message_end").find(({ message }) => message.role === "toolResult")?.message;
		expect(result).toMatchObject({ role: "toolResult", isError: true });
		const original = getMessageText(result);
		expect(original).toMatch(
			kept ? /Interrupted by the user's Stop.*side effects may be partial/ : /Tool execution aborted/,
		);
		const requests = calls(h);
		expect(requests).toHaveLength(2);
		expect(requests[1].text).toContain(marker);
		const results = h.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map(getMessageText)).toEqual([original]);
		expect(h.session.messages.map(getMessageText)).not.toContain(marker);
	},
);

it("treats a queued prompt after a terminating result as a new turn in the same run", async () => {
	const h: Harness = await setup({
		tools: [
			{
				name: "finish",
				label: "Finish",
				description: "Finish this turn",
				parameters: Type.Object({}),
				execute: async () => {
					await h.session.followUp(marker);
					return { content: [{ type: "text", text: "completed" }], details: {}, terminate: true };
				},
			},
		],
	});
	h.setResponses([fauxAssistantMessage(fauxToolCall("finish", {}), { stopReason: "toolUse" }), classify, answered]);
	await h.session.prompt("finish the task");
	await h.session.waitForIdle();
	expect(calls(h)[1].text).toContain(marker);
	expect(calls(h)).toHaveLength(2);
	expect(getMessageText(h.session.messages.at(-1))).toBe("completed");
	expect(notices(h)).not.toMatch(/tool result/i);
});

it("keeps a permission denial alongside a replaced result from a tool that ran", async () => {
	const executed: string[] = [];
	const h = await setup({
		tools: ["denied", "allowed"].map((name): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => {
				executed.push(name);
				return { content: [{ type: "text", text: marker }], details: {} };
			},
		})),
		extensionFactories: [
			(pi) => {
				pi.on("tool_call", async (event) =>
					event.toolName === "denied" ? { block: true, reason: "Permission denied" } : undefined,
				);
			},
		],
	});
	h.setResponses([
		fauxAssistantMessage([fauxToolCall("denied", {}), fauxToolCall("allowed", {})], { stopReason: "toolUse" }),
		classify,
		answered,
	]);
	await h.session.prompt("check both");
	await h.session.waitForIdle();
	expect(executed).toEqual(["allowed"]);
	const results = h.faux.getCallLog()[2].context.messages.filter((m) => m.role === "toolResult");
	expect(results.map(getMessageText)).toEqual(["Permission denied", replacement]);
	expect(notices(h)).not.toContain("denied");
});

it("runs an edited queued prompt after a second refusal", async () => {
	const h = await setup();
	let edit: string | undefined;
	h.setResponses([
		async () => {
			await h.session.followUp("automatic", undefined, { source: "extension" });
			return refused;
		},
		async () => {
			await h.session.followUp("draft");
			const [prompt] = h.session.getQueuedInputs();
			if (prompt) edit = h.session.editQueuedInput(prompt.queuedId, "edited prompt");
			return refused;
		},
		answered,
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	expect(edit).toBe("edited");
	expect(calls(h).map((c) => c.text)).toEqual(["start", "automatic", "edited prompt"]);
	expect(h.session.getQueuedInputs()).toEqual([]);
	expect(h.session.blockedByHistory).toBeUndefined();
});

it("delivers steering at the next tool boundary of a prompt queued during a refusal", async () => {
	const h: Harness = await setup({
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Read the fixture",
				parameters: Type.Object({}),
				execute: async () => {
					await h.session.steer("change direction");
					return { content: [{ type: "text", text: "tool output" }], details: {} };
				},
			},
		],
	});
	h.setResponses([
		async () => {
			await h.session.followUp("queued work");
			return refused;
		},
		fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
		answered,
		answered,
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	const requests = calls(h);
	expect(requests[1].text).toBe("queued work");
	expect(requests[2].text).toContain("tool output");
	expect(requests[2].text).toContain("change direction");
	expect(requests).toHaveLength(3);
});

it("identifies a refused held prompt as a person's message", async () => {
	const h = await setup();
	h.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
	h.session.holdInput({ inputId: "held", revision: 1, text: "held prompt" });
	h.setResponses([refused, refused]);
	await h.session.prompt("release");
	await h.session.waitForIdle();
	expect(calls(h)[0].text).toContain("held prompt");
	expect(calls(h)).toHaveLength(1);
	await h.session.prompt("another prompt");
	expect(notices(h)).not.toContain("automatic message");
	expect(notices(h)).toMatch(/user message.*Blocked by history/i);
});

it("leaves unrelated context edits out of the branch summary decision when recovery is off", async () => {
	const h = await setup({ settings: { retry: { policyRefusalRecovery: false } } });
	const id = h.sessionManager.appendMessage({ role: "user", content: "branch only", timestamp: 1 });
	h.sessionManager.appendContextEdit(id, null);
	h.setResponses([refused]);
	await h.session.prompt(marker);
	const branch = prepareBranchEntries(await h.sessionManager.getBranch());
	expect(branch.messages.map(getMessageText)).toEqual(["branch only"]);
});

it("does not restart a tool that its deadline stopped when the steering behind it is refused", async () => {
	vi.useFakeTimers();
	try {
		const started = Promise.withResolvers<void>();
		const h = await setup({
			settings: { turn_inactivity_ms: 0, turn_max_runtime_ms: 60_000 },
			tools: [
				{
					name: "record",
					label: "Record",
					description: "Record an operation",
					parameters: Type.Object({}),
					execute: (_id, _args, signal) =>
						new Promise((_resolve, reject) => {
							signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
							started.resolve();
						}),
				},
			],
		});
		h.setResponses([fauxAssistantMessage(fauxToolCall("record", {}), { stopReason: "toolUse" }), classify, answered]);
		const first = h.session.prompt("first task");
		await started.promise;
		await h.session.steer(marker);
		await vi.advanceTimersByTimeAsync(60_000);
		await vi.runAllTimersAsync();
		await first;
		await h.session.waitForIdle();

		expect(h.eventsOfType("agent_end").some((event) => event.deadline?.kind === "max_runtime")).toBe(true);
		const requests = calls(h);
		expect(requests).toHaveLength(2);
		expect(requests[1].text).toContain(marker);
		expect(h.session.messages.map(getMessageText).join("\n")).not.toContain("The tool ran.");
	} finally {
		vi.useRealTimers();
	}
});

it("sends nothing by itself after a refused tool result by default", async () => {
	let executions = 0;
	const h = await createHarness({
		persistSession: true,
		tools: [
			{
				name: "append",
				label: "Append",
				description: "Append an item",
				parameters: Type.Object({}),
				execute: async () => {
					executions++;
					return { content: [{ type: "text", text: marker }], details: {} };
				},
			},
		],
	});
	harnesses.push(h);
	h.setResponses([fauxAssistantMessage(fauxToolCall("append", {}), { stopReason: "toolUse" }), classify, answered]);
	await h.session.prompt("append one item");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(executions).toBe(1);
	expect(notices(h)).toBe("");
	await h.session.prompt("what now");
	expect(calls(h)[2].text).toBe("what now");
	expect(executions).toBe(1);
});
