import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { prepareBranchEntries } from "../../../src/core/compaction/branch-summarization.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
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
	const h = await createHarness({ persistSession: true, ...options });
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

it("continues a released automatic delivery when the message that released it is refused", async () => {
	const h = await setup();
	h.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
	expect(h.session.noteAutomaticInput("review ready")).toBe(true);
	h.setResponses([classify, classify]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(calls(h)[1]?.text).toContain("review ready");
	expect(calls(h)[1]?.text).not.toContain(marker);
	expect(h.session.pausedNoticeCount).toBe(0);
	expect(h.session.holds).toEqual([]);
});

const replacement = "The tool ran. Its result was removed because the provider refused it under its usage policy.";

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

it("resumes an earlier unfinished request by default and leaves it waiting when recovery is off", async () => {
	for (const enabled of [false, true]) {
		const h = await setup(enabled ? {} : { settings: { retry: { policyRefusalRecovery: false } } });
		h.sessionManager.appendMessage({ role: "user", content: "unfinished task", timestamp: 1 });
		await h.session.refreshContext();
		h.setResponses([classify, classify]);
		await h.session.prompt(marker);
		await h.session.waitForIdle();
		if (enabled) {
			expect(calls(h)[1]).toEqual({ model: "faux-1", text: "unfinished task" });
			expect(getAssistantTexts(h)).toEqual(["finished"]);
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
	h.sessionManager.appendMessage({ role: "user", content: "pending task", timestamp: 1 });
	await h.session.refreshContext();
	h.setResponses([classify, classify, answered]);
	await h.session.prompt("newest request");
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

it("answers held human input after removing the prompt that released it", async () => {
	const h = await setup();
	h.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
	h.session.holdInput({ inputId: "held", revision: 1, text: "human request" });
	h.setResponses([classify, classify]);
	await h.session.prompt(marker);
	await h.session.waitForIdle();
	expect(calls(h)[1]?.text).toContain("human request");
	expect(calls(h)[1]?.text).not.toContain(marker);
	expect(getAssistantTexts(h)).toEqual(["finished"]);
});

it("does not start a continuation after a listener disposes the session during the notice", async () => {
	const h = await setup({ settings: { compaction: { enabled: false } } });
	h.sessionManager.appendMessage({ role: "user", content: "earlier work", timestamp: 1 });
	await h.session.refreshContext();
	h.setResponses([classify, answered]);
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
	const tail = h.session.messages.at(-1);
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
	expect(calls(h)[1].text).toContain("held prompt");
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

// senpi#10102. The classifier sees a marker in the summary even after the newest input is gone.
async function withHistory(chain: string[] = [], recovery = true, summary = marker) {
	const h = await setup({
		models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-3" }],
		settings: {
			retry: {
				fallbackChains: chain.length ? { "faux/faux-1": chain } : {},
				fallbackRevertPolicy: "never",
				...(recovery ? {} : { policyRefusalRecovery: false }),
			},
		},
	});
	registerFallbackModels(h, "other", ["faux-1", "faux-2", "faux-3"]);
	const manager = h.sessionManager;
	manager.appendMessage({ role: "user", content: "never publish", timestamp: 1 });
	const edit = fauxToolCall("edit", { path: "guide.md" });
	manager.appendMessage(fauxAssistantMessage(edit, { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: edit.id,
		toolName: "edit",
		isError: false,
		content: [{ type: "text", text: "changed" }],
		timestamp: 2,
	});
	manager.appendMessage(fauxAssistantMessage("old answer"));
	manager.appendCustomEntry("senpi.todo-state", {
		phases: [
			{
				name: "Review",
				tasks: [
					{ content: "check links", status: "in_progress" },
					{ content: "done item", status: "completed" },
				],
			},
		],
	});
	manager.appendCompaction(summary, null, 300);
	await h.session.refreshContext();
	return h;
}

it.each(["newest input", "summary"])("rebuilds once after two refusals with a marker in the %s", async (source) => {
	const inSummary = source === "summary";
	const h = await withHistory(["other/faux-2"], true, inSummary ? marker : "old summary");
	const suffix = inSummary ? "" : " " + marker;
	const manager = h.sessionManager;
	manager.appendMessage({ role: "user", content: "finish the review", timestamp: 3 });
	manager.appendCustomMessageEntry("test.reminder", "never push", false);
	await h.session.refreshContext();
	h.setResponses([
		async (context) => {
			await h.session.followUp("second input" + suffix);
			return context.messages.some((m) => getMessageText(m).includes(marker)) ? refused : answered;
		},
		classify,
		classify,
	]);
	await h.session.prompt("first input" + suffix);
	await h.session.waitForIdle();
	const requests = calls(h);
	expect(requests.map((call) => call.model)).toEqual(["faux-1", "faux-1", "faux-1"]);
	expect(requests[1].text).toContain(inSummary ? marker : "old summary");
	expect(requests[1].text).not.toContain("first input");
	expect(requests[1].text).toContain("second input");
	for (const kept of ["finish the review", "check links", "guide.md", "never push", "never publish"])
		expect(requests[2].text).toContain(kept);
	expect(requests[2].text).not.toMatch(/refusal-marker|obsolete|old answer|done item|first input|second input/);
	expect(notices(h)).toMatch(/without a model.*session file.*\/tree.*\/fork/);
	expect(h.session.blockedByHistory).toBeUndefined();
	expect(getAssistantTexts(h)).toEqual(["finished"]);
	expect((await manager.getFullBranch()).filter((e) => e.type === "compaction")).toHaveLength(2);
});

// senpi#10102. An open task records progress, even when its next step requires approval.
it.each([true, false])("keeps idle tasks waiting for approval (recovery %s)", async (enabled) => {
	const h = await withHistory([], enabled);
	h.sessionManager.appendMessage(fauxAssistantMessage("check links waits for approval"));
	await h.session.refreshContext();
	h.setResponses([classify, classify, answered]);
	await h.session.prompt("first");
	await h.session.prompt("second");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(h.session.blockedByHistory?.refusals).toBe(2);
	expect(JSON.stringify(h.session.messages)).toContain("waits for approval");
	expect(JSON.stringify(h.session.messages)).toContain(marker);
	if (!enabled) expect(notices(h)).toBe("");
});

// senpi#10102. No compaction exists and neither refused question leaves another request.
it("keeps standing instructions and ordinary conversation after two refused prompts", async () => {
	const h = await setup();
	for (let i = 0; i < 50; i++) {
		h.sessionManager.appendMessage({ role: "user", content: i ? "question " + i : "never push", timestamp: i + 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage("decision " + i));
	}
	await h.session.refreshContext();
	h.setResponses([refused, refused, answered]);
	await h.session.prompt("flagged question");
	await h.session.prompt("rephrased question");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	await h.session.prompt("what did we decide?");
	const context = calls(h)[2].text;
	expect(context).toContain("never push");
	for (let i = 0; i < 50; i++) expect(context).toContain("decision " + i);
	expect(context).not.toMatch(/flagged|rephrased/);
	expect((await h.sessionManager.getFullBranch()).some((e) => e.type === "compaction")).toBe(false);
});

function queueWork(h: Harness): Step {
	return async () => {
		await h.session.followUp("live work", undefined, { source: "extension" });
		return refused;
	};
}

it.each(["Stop", "disposal"])("honors %s while reading the old branch for a rebuild", async (exit) => {
	const h = await withHistory(["other/faux-2"]);
	h.setResponses([classify, queueWork(h), answered]);
	await h.session.prompt("first");
	const read = h.sessionManager.getFullBranch.bind(h.sessionManager);
	let stopping: Promise<void> | undefined;
	const spy = vi.spyOn(h.sessionManager, "getFullBranch").mockImplementationOnce(async (...args) => {
		const entries = await read(...args);
		stopping = exit === "Stop" ? h.session.stop() : Promise.resolve(h.session.dispose());
		return entries;
	});
	await h.session.prompt("second");
	await stopping;
	spy.mockRestore();
	expect(stopping).toBeDefined();
	if (exit === "Stop") {
		await h.session.waitForIdle();
		expect((await read()).filter((e) => e.type === "compaction")).toHaveLength(1);
		expect(h.session.model?.id).toBe("faux-1");
	}
	expect(calls(h)).toHaveLength(2);
});

it.each(["answer", "refusal", "outage"])(
	"uses one different upstream after the rebuilt request is refused (%s)",
	async (outcome) => {
		const h = await withHistory(["other/faux-1", "other/faux-2", "other/faux-3"]);
		h.setResponses([
			classify,
			queueWork(h),
			async () => {
				await h.session.followUp("independent work", undefined, { source: "extension" });
				return refused;
			},
			outcome === "answer"
				? async () => {
						await h.session.followUp("queued question");
						return answered;
					}
				: outcome === "refusal"
					? refused
					: fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			answered,
			answered,
		]);
		await h.session.prompt("first");
		await h.session.prompt("second");
		await h.session.waitForIdle();
		const requests = calls(h);
		const expectedModels = ["faux-1", "faux-1", "faux-1", "faux-2"];
		if (outcome === "answer") {
			expectedModels.push("faux-1");
			expect(requests[4]?.text).toContain("queued question");
		}
		expect(requests.map((c) => c.model)).toEqual(expectedModels);
		expect(requests[2].text).toContain("check links");
		expect(requests[3].text).toContain("independent work");
		expect(requests[3].text).not.toMatch(/refusal-marker|first|second|live work/);
		expect(notices(h)).toContain("other/faux-2");
		expect(h.session.model?.id).toBe("faux-1");
		if (outcome === "answer") expect(h.session.blockedByHistory).toBeUndefined();
		else {
			expect(h.session.holds.map((hold) => hold.kind)).toContain("blocked_by_history");
			expect(notices(h)).toMatch(/blocked.*retry\.fallbackChains/i);
		}
		const file = h.sessionManager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const reopened = SessionManager.open(file);
		try {
			const context = await reopened.buildSessionContext();
			expect(context.model).toEqual({ provider: "faux", modelId: "faux-1" });
			expect(JSON.stringify(context.messages)).not.toMatch(/refusal-marker|live work/);
			expect((await reopened.getFullBranch()).filter((e) => e.type === "compaction")).toHaveLength(2);
		} finally {
			reopened.dispose();
		}
		await h.session.prompt("next question");
		await h.session.waitForIdle();
		expect(calls(h).at(-1)?.model).toBe("faux-1");
		expect(h.session.blockedByHistory).toBeUndefined();
	},
);

it.each(["alias", "gateway", "retry", "outage fallback"])(
	"keeps the receipt and skips the same upstream after %s without a compaction",
	async (route) => {
		let executions = 0;
		const alias = route === "gateway" ? "vendor/faux-1" : "faux-2";
		const h = await setup({
			models: [{ id: "faux-1" }, { id: alias }, { id: "faux-3" }],
			upstreamModelId: route === "outage fallback" || route === "gateway" ? undefined : "faux-2",
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 0,
					maxRetries: route === "retry" ? 1 : 0,
					fallbackChains: { "faux/faux-1": ["other/" + alias, "other/faux-3"] },
				},
			},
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
		registerFallbackModels(h, "other", [alias, "faux-3"]);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
			...(route === "alias" || route === "gateway"
				? []
				: [fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]),
			classify,
			refused,
			classify,
			answered,
		]);
		await h.session.prompt("check fixture");
		await h.session.waitForIdle();
		const requests = calls(h);
		expect(requests).toHaveLength(route === "alias" || route === "gateway" ? 4 : 5);
		if (route === "outage fallback") expect(requests[2].model).toBe("faux-2");
		expect(requests.at(-1)?.model).toBe("faux-3");
		for (const request of requests.slice(-2)) {
			expect(request.text).toContain(replacement);
			expect(request.text).not.toContain(marker);
		}
		expect(executions).toBe(1);
		expect((await h.sessionManager.getFullBranch()).some((e) => e.type === "compaction")).toBe(false);
		await h.session.prompt("next question");
		expect(calls(h).at(-1)?.model).toBe(calls(h)[0].model);
	},
);

// senpi#10102. Only a compaction can be replaced. Ordinary turns survive either route.
it.each(["turn", "summary", "all refuse"])(
	"preserves ordinary history and runs a tool only once (%s)",
	async (source) => {
		let executions = 0;
		const h = await setup({
			models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-3" }],
			settings: { retry: { fallbackChains: { "faux/faux-1": ["other/faux-2", "other/faux-3"] } } },
			tools: [
				{
					name: "inspect",
					label: "Inspect",
					description: "Read the fixture",
					parameters: Type.Object({}),
					execute: async () => {
						executions++;
						return { content: [{ type: "text", text: "private output" }], details: {} };
					},
				},
			],
		});
		registerFallbackModels(h, "other", ["faux-2", "faux-3"]);
		const manager = h.sessionManager;
		manager.appendMessage({ role: "user", content: "earlier brief", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage(source === "turn" ? marker : "old answer"));
		if (source !== "turn") manager.appendCompaction(marker, null, 300);
		await h.session.refreshContext();
		h.setResponses([
			answered,
			fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }),
			classify,
			classify,
			...(source === "turn" ? [answered] : [refused, source === "all refuse" ? refused : classify]),
			answered,
		]);
		await h.session.prompt("ordinary turn");
		await h.session.waitForIdle();
		expect(calls(h)[0].text).toContain(marker);
		expect(calls(h)[0].text).toContain("earlier brief");
		expect((await manager.getFullBranch()).filter((e) => e.type === "compaction")).toHaveLength(
			source === "turn" ? 0 : 1,
		);
		await h.session.prompt("check fixture");
		await h.session.waitForIdle();
		const requests = calls(h);
		expect(executions).toBe(1);
		expect(requests.map((r) => r.model)).toEqual([...Array(source === "turn" ? 4 : 5).fill("faux-1"), "faux-2"]);
		expect(requests[2].text).toContain("private output");
		expect(requests[3].text).toContain(marker);
		for (const request of requests.slice(4)) {
			expect(request.text).toContain("check fixture");
			expect(request.text).toContain(replacement);
			expect(request.text).toContain("ordinary turn");
			expect(request.text).not.toContain("private output");
			expect(request.text.includes(marker)).toBe(source === "turn");
			expect(request.text).toContain("earlier brief");
		}
		if (source === "all refuse") expect(h.session.blockedByHistory?.refusals).toBe(4);
		else {
			expect(h.session.blockedByHistory).toBeUndefined();
			expect(getAssistantTexts(h).at(-1)).toBe("finished");
		}
		const branch = await manager.getFullBranch();
		expect(JSON.stringify(branch)).toContain(marker);
		expect(JSON.stringify(prepareBranchEntries(branch).messages).includes(marker)).toBe(source === "turn");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const reopened = await setup({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
		reopened.setResponses([answered]);
		await reopened.session.prompt("next question");
		await reopened.session.waitForIdle();
		expect(calls(reopened)).toHaveLength(1);
		expect(calls(reopened)[0].model).toBe("faux-1");
		expect(calls(reopened)[0].text).toContain(replacement);
		expect(calls(reopened)[0].text.includes(marker)).toBe(source === "turn");
		expect(calls(reopened)[0].text).not.toContain("private output");
	},
);

// senpi#10102. Releasing an earlier Stop with unrelated input must not revive old todos.
it("keeps the original summary and leaves stopped tasks idle across reopen", async () => {
	const original = await withHistory();
	await original.session.stop();
	const file = original.sessionManager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	const h = await setup({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
	h.setResponses([classify, classify, answered]);
	await h.session.prompt("new question");
	await h.session.prompt("unrelated question");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(2);
	expect(h.session.blockedByHistory?.refusals).toBe(2);
	expect(JSON.stringify(h.session.messages)).toContain(marker);
});

// senpi#10102. Stop can land after the checkpoint is durable, before admission.
it("does not admit a task stopped at the recovery notice, even after reopening and releasing Stop", async () => {
	const h = await withHistory(["other/faux-2"]);
	let stopped: Promise<void> | undefined;
	h.session.subscribe((event) => {
		if (
			event.type === "message_start" &&
			event.message.role === "custom" &&
			event.message.customType === "policy-refusal" &&
			getMessageText(event.message).includes("without a model")
		)
			stopped = h.session.stop();
	});
	h.setResponses([classify, queueWork(h), answered]);
	await h.session.prompt("first");
	await h.session.prompt("second");
	await stopped;
	await h.session.waitForIdle();
	expect(stopped).toBeDefined();
	expect(calls(h)).toHaveLength(2);
	const file = h.sessionManager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	const reopened = await setup({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
	reopened.setResponses([refused, answered]);
	await reopened.session.prompt("an unrelated request");
	await reopened.session.waitForIdle();
	expect(calls(reopened)).toHaveLength(1);
	expect(calls(reopened)[0].text).not.toContain("live work");
});

// senpi#10102. Multiple unanswered deliveries survive in their original order.
it("retains all unanswered inputs when the summary changes", async () => {
	const h = await withHistory();
	h.sessionManager.appendCustomMessageEntry("session_control_delivery", "inspect report", false);
	h.sessionManager.appendCustomMessageEntry("session_control_delivery", "also inspect appendix", false);
	h.sessionManager.appendCustomMessageEntry("rpc-automatic-input", "include figures", false);
	await h.session.refreshContext();
	h.setResponses([
		async () => {
			await h.session.followUp("second");
			return refused;
		},
		classify,
		classify,
	]);
	await h.session.prompt("first");
	await h.session.waitForIdle();
	const requests = calls(h);
	expect(requests).toHaveLength(3);
	expect(requests[2].text).toMatch(/inspect report[\s\S]*also inspect appendix[\s\S]*include figures/);
	expect(requests[2].text).not.toContain(marker);
});

// senpi#10102. The turn opened without a user's message. A compaction retained only the call.
it.each(["session_control_delivery", "rpc-automatic-input", "goal-continuation"])(
	"recovers the %s request behind a retained tool call",
	async (customType) => {
		const h = await recoveryTool(true);
		h.setResponses([inspectReport(), classify, classify, classify]);
		await h.session.sendCustomMessage(
			{ customType, content: "inspect my report", display: false },
			{ triggerTurn: true },
		);
		await h.session.waitForIdle();
		const requests = calls(h);
		expect(requests).toHaveLength(4);
		expect(requests[3].text).toContain("inspect my report");
		expect(requests[3].text).toContain(replacement);
		expect(requests[3].text).not.toContain(marker);
	},
);

async function recoveryTool(compact = false) {
	const h = await setup({
		models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-3" }],
		settings: {
			retry: { enabled: true, baseDelayMs: 0, maxRetries: 1, fallbackChains: { "faux/faux-1": ["other/faux-2"] } },
		},
		extensionFactories: [
			(pi) => {
				if (compact)
					pi.on("turn_end", (event) => {
						if (event.toolResults.length)
							return {
								entries: [{ type: "compaction", summary: marker, firstKeptEntryId: event.messageEntryId }],
							};
					});
			},
		],
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Inspect report",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "report" }], details: {} }),
			},
		],
	});
	registerFallbackModels(h, "other", ["faux-2"]);
	return h;
}

const inspectReport = () => fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" });

// senpi#10102. A late response from another provider must not win over the manual selection.
it("honors a model selected during recovery on the next tool step", async () => {
	const h = await recoveryTool();
	h.setResponses([
		inspectReport(),
		refused,
		refused,
		async () => {
			const chosen = h.getModel("faux-3");
			if (!chosen) throw new Error("missing choice");
			await h.session.setModel(chosen);
			return inspectReport();
		},
		answered,
	]);
	await h.session.prompt("inspect report");
	await h.session.waitForIdle();
	expect(calls(h).map((c) => c.model)).toEqual(["faux-1", "faux-1", "faux-1", "faux-2", "faux-3"]);
});

// senpi#10102. Replay the actual cross-provider wire id. The faux transport always stamps its own provider.
it("restores a manual choice even if the other provider replied after the switch", async () => {
	const h = await setup();
	const manager = h.sessionManager;
	manager.appendModelChange("other", "faux-2", "fallback", "faux", "faux-1");
	manager.appendModelChange("faux", "faux-3", undefined, "faux", "faux-1", {
		origin: { source: "rpc" },
		duringTurn: true,
	});
	manager.appendMessage({ ...answered, provider: "other", model: "faux-2" });
	const file = h.sessionManager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	const reopened = SessionManager.open(file);
	try {
		expect((await reopened.buildSessionContext()).model).toEqual({ provider: "faux", modelId: "faux-3" });
	} finally {
		reopened.dispose();
	}
});

// senpi#10102. A person waiting behind a receipt owns the next request and its normal retry budget.
it("uses the selected model and retries an overload on a queued human prompt", async () => {
	const h = await recoveryTool();
	h.setResponses([
		inspectReport(),
		refused,
		async () => {
			await h.session.followUp("my question");
			return refused;
		},
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		answered,
	]);
	await h.session.prompt("inspect report");
	await h.session.waitForIdle();
	expect(calls(h).map((c) => c.model)).toEqual(Array(5).fill("faux-1"));
	for (const request of calls(h).slice(-2)) expect(request.text).toContain("my question");
	expect(getAssistantTexts(h).at(-1)).toBe("finished");
});

// senpi#10102. Unlike Stop these exits leave no session_hold on disk.
it.each(["abort", "deadline"])("does not resurrect idle todos after %s and reopen", async (exit) => {
	vi.useFakeTimers();
	try {
		const seeded = await withHistory();
		const file = seeded.sessionManager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const started = Promise.withResolvers<void>();
		const h = await setup({
			sessionManager: SessionManager.open(file),
			restoreSessionContext: true,
			settings: { turn_inactivity_ms: 0, turn_max_runtime_ms: 60_000 },
			tools: [
				{
					name: "inspect",
					label: "Inspect",
					description: "Inspect report",
					parameters: Type.Object({}),
					execute: (_id, _args, signal) =>
						new Promise((_resolve, reject) => {
							signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
							started.resolve();
						}),
				},
			],
		});
		h.setResponses([inspectReport()]);
		const first = h.session.prompt("begin");
		await started.promise;
		if (exit === "deadline") await vi.advanceTimersByTimeAsync(60_000);
		else await h.session.abort();
		await vi.runAllTimersAsync();
		await first;
		await h.session.waitForIdle();
		if (exit === "deadline")
			expect(h.eventsOfType("agent_end").some((e) => e.deadline?.kind === "max_runtime")).toBe(true);
		const reopened = await setup({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
		reopened.setResponses([refused, refused, answered]);
		await reopened.session.prompt("unrelated question");
		await reopened.session.prompt("different question");
		await reopened.session.waitForIdle();
		expect(calls(reopened)).toHaveLength(2);
		expect(JSON.stringify(reopened.session.messages)).toContain(marker);
	} finally {
		vi.useRealTimers();
	}
});

// senpi#10102. A terminating tool finishes the task as decisively as a text answer.
it("clears the refusal streak when a tool finishes the turn", async () => {
	const h = await setup({
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Finish",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "done" }], details: {}, terminate: true }),
			},
		],
	});
	h.setResponses([refused, inspectReport(), refused]);
	await h.session.prompt("first");
	await h.session.prompt("finish");
	await h.session.waitForIdle();
	await h.session.prompt("another question");
	await h.session.waitForIdle();
	expect(calls(h)).toHaveLength(3);
	expect(h.session.blockedByHistory).toBeUndefined();
});
