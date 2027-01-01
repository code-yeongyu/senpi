// senpi#10102. Check what crosses the provider and tool boundaries after a refusal.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../../../src/core/compaction/index.ts";
import askUserExtension from "../../../src/core/extensions/builtin/ask-user/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";
import { ANSWER, askCall, assistantCalls, COMMENT, TYPED } from "../helpers/ask-user-words-fixture.ts";
import { createBoundLifecycleHarness, nextSessionEvent } from "../lifecycle-test-harness.ts";

const refused = fauxAssistantMessage("", {
	stopReason: "error",
	stopDetails: { type: "refusal" },
	errorMessage: "Provider policy",
});
const answer = fauxAssistantMessage("finished");
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function setup(options: HarnessOptions = {}) {
	const h = await createHarness({
		persistSession: true,
		...options,
		settings: { ...options.settings, retry: { policyRefusalRecovery: true, ...options.settings?.retry } },
	});
	harnesses.push(h);
	return h;
}

function requests(h: Harness) {
	return h.faux.getCallLog().map((call) => call.context.messages.map(getMessageText).join("\n"));
}

function notices(h: Harness) {
	return h
		.eventsOfType("message_start")
		.flatMap(({ message }) =>
			message.role === "custom" && message.customType === "policy-refusal" && message.display
				? [getMessageText(message)]
				: [],
		)
		.join("\n");
}

it.each([false, true])(
	"removes refused Ask User words from requests, compaction and reopen (fallback %s)",
	async (fallback) => {
		const h = await setup({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			extensionFactories: [{ factory: askUserExtension }],
			settings: {
				askUser: { enabled: true },
				retry: { enabled: true, maxRetries: 0, fallbackChains: { "faux/faux-1": ["other/faux-2"] } },
			},
		});
		registerFallbackModels(h, "other", ["faux-2"]);
		await h.session.bindExtensions({ uiContext: createTestUiContext({ question: async () => ANSWER }), mode: "tui" });
		const classify: Parameters<Harness["setResponses"]>[0][number] = (ctx) =>
			ctx.messages.some((message) => getMessageText(message).includes(TYPED)) ? refused : answer;
		h.setResponses([
			assistantCalls(askCall(true)),
			...(fallback ? [fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })] : []),
			classify,
			classify,
			classify,
			classify,
		]);
		await h.session.prompt("Set up auth");
		await h.session.waitForIdle();
		await h.session.prompt("unrelated prompt");
		await h.session.waitForIdle();
		const index = fallback ? 2 : 1;
		const calls = requests(h);
		expect(calls[index]).toContain(TYPED);
		expect(h.faux.getCallLog()[index].modelId).toBe(fallback ? "faux-2" : "faux-1");
		expect(calls[index + 1]).toContain("The tool ran.");
		expect(calls[index + 2]).toContain("unrelated prompt");
		expect(h.faux.getCallLog()[index + 2].modelId).toBe("faux-1");
		const prep = prepareCompaction(
			await h.sessionManager.getBranch(),
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			true,
		);
		if (!prep) throw new Error("Missing compaction preparation");
		const summaryInput = convertToLlm([...prep.messagesToSummarize, ...prep.turnPrefixMessages]);
		// Without the outage the receipt falls into the kept part, which the reopened session below shows.
		if (fallback) expect(summaryInput.map(getMessageText).join("\n")).toContain("The tool ran.");
		const file = h.sessionManager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const reopened = SessionManager.open(file);
		try {
			const restored = convertToLlm((await reopened.buildSessionContext()).messages);
			expect(restored.map(getMessageText).join("\n")).toContain("The tool ran.");
			const receipt = (await reopened.getBranch()).find(
				(e) => e.type === "message" && e.message.role === "toolResult",
			);
			if (!receipt) throw new Error("Missing tool result");
			reopened.appendContextEdit(receipt.id, { content: "[result omitted]" });
			const editedAgain = convertToLlm((await reopened.buildSessionContext()).messages);
			expect(editedAgain.map(getMessageText).join("\n")).toContain("[result omitted]");
			for (const text of [
				...calls.slice(index + 1),
				...[summaryInput, restored, editedAgain].map((messages) => JSON.stringify(messages)),
			]) {
				expect(text).not.toContain(TYPED);
				expect(text).not.toContain(COMMENT);
			}
		} finally {
			reopened.dispose();
		}
	},
);

it.each(["steer", "followUp"] as const)(
	"a waiting person goes before automatic %s input and cannot unlock more attempts",
	async (mode) => {
		const h = await setup();
		let attempts = 0;
		const step = async () => {
			if (++attempts === 1) {
				if (mode === "followUp") {
					for (let i = 0; i < 5; i++)
						await h.session.followUp("automatic " + i, undefined, { source: "extension" });
				}
				await h.session.followUp("person");
			}
			if (mode === "steer" && attempts <= 9) await h.session.steer("same", undefined, { source: "extension" });
			return refused;
		};
		h.setResponses(Array.from({ length: 12 }, () => step));
		await h.session.prompt("same");
		await h.session.waitForIdle();
		expect(requests(h)).toEqual(["same", "person"]);
		expect(h.session.blockedByHistory).toBeDefined();
		expect(h.session.getQueuedInputs()).toHaveLength(mode === "steer" ? 2 : 5);
	},
);

it("removes and identifies every follow-up in a refused all-mode batch while later input goes on", async () => {
	const h = await setup();
	h.session.setFollowUpMode("all");
	h.setResponses([
		async () => {
			await h.session.followUp("flagged");
			await h.session.followUp("clean");
			return answer;
		},
		async (ctx) => {
			await h.session.followUp("later");
			return ctx.messages.some((m) => getMessageText(m).includes("flagged")) ? refused : answer;
		},
		answer,
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	const calls = requests(h);
	expect(calls[1]).toContain("flagged\nclean");
	expect(calls[2]).toContain("later");
	expect(calls[2]).not.toMatch(/flagged|clean/);
	const batch = (await h.sessionManager.getBranch()).filter(
		(e) =>
			e.type === "message" && e.message.role === "user" && ["flagged", "clean"].includes(getMessageText(e.message)),
	);
	expect(batch).toHaveLength(2);
	for (const entry of batch) expect(notices(h)).toContain(entry.id);
});

it.each([
	["notice", "person"],
	["person", "notice"],
])("removes a refused notice and the message that steered with it (%s first)", async (first) => {
	const h = await setup();
	h.session.setSteeringMode("all");
	const notice = () =>
		h.session.sendCustomMessage(
			{ customType: "monitor-test", content: "flagged", display: true },
			{ deliverAs: "steer", triggerTurn: true },
		);
	h.setResponses([
		async () => {
			if (first === "notice") await notice();
			await h.session.steer("clean");
			if (first === "person") await notice();
			return answer;
		},
		refused,
		answer,
		answer,
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	expect(requests(h)[1]).toMatch(/flagged/);
	expect(requests(h)[1]).toMatch(/clean/);
	await h.session.prompt("next");
	await h.session.waitForIdle();
	for (const text of requests(h).slice(2)) expect(text).not.toMatch(/flagged|clean/);
	expect(requests(h).at(-1)).toContain("next");
});

it("removes a refused notice that woke the session and the message that joined it", async () => {
	const h = await setup();
	h.setResponses([refused, answer, answer]);
	let steered: Promise<unknown> | undefined;
	h.session.subscribe((event) => {
		if (event.type === "agent_start") steered ??= h.session.steer("clean");
	});
	await h.session.sendCustomMessage(
		{ customType: "monitor-test", content: "flagged", display: true },
		{ triggerTurn: true },
	);
	await steered;
	await h.session.waitForIdle();
	expect(requests(h)[0]).toMatch(/flagged/);
	expect(requests(h)[0]).toMatch(/clean/);
	await h.session.prompt("next");
	await h.session.waitForIdle();
	for (const text of requests(h).slice(1)) expect(text).not.toMatch(/flagged|clean/);
	expect(requests(h).at(-1)).toContain("next");
});

const declines =
	(pattern: RegExp): Parameters<Harness["setResponses"]>[0][number] =>
	(ctx) =>
		pattern.test(ctx.messages.map(getMessageText).join("\n")) ? refused : answer;

// senpi#10102. An older refusal must not count across a finished tool turn written without outcomes.
it("keeps the completed request and result through two refusals after enabling recovery", async () => {
	const first = await setup({
		settings: { retry: { policyRefusalRecovery: false } },
		tools: [
			{
				name: "finish",
				label: "Finish",
				description: "Finish the turn",
				parameters: Type.Object({}),
				execute: async () => ({
					content: [{ type: "text", text: "completed result" }],
					details: {},
					terminate: true,
				}),
			},
		],
	});
	first.setResponses([refused, assistantCalls(fauxToolCall("finish", {}))]);
	await first.session.prompt("earlier refusal");
	await first.session.prompt("completed request");
	await first.session.waitForIdle();
	const file = first.sessionManager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	first.session.dispose();
	const h = await setup({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
	h.setResponses([refused, refused, answer]);
	await h.session.prompt("unrelated one");
	expect(h.session.blockedByHistory).toBeUndefined();
	await h.session.prompt("unrelated two");
	expect(h.session.blockedByHistory?.refusals).toBe(2);
	await h.session.prompt("fresh");
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(3);
	for (const text of requests(h)) {
		expect(text).toContain("completed request");
		expect(text).toContain("completed result");
	}
});

// senpi#10102. senpi-task's buildCompletionMessage sends an array. The idle coordinator wraps each
// completion in a wake, and the engine stores each item's own details if Stop holds the batch.
it.each(["direct", "batch", "held"])("keeps the task_output IDs from a %s child completion", async (route) => {
	let api: ExtensionAPI | undefined;
	const h = await setup({
		extensionFactories: [
			(pi) => {
				api = pi;
			},
		],
	});
	if (!api) throw new Error("Extension API was not loaded");
	h.setResponses([answer]);
	await h.session.prompt("anchor");
	const anchor = h.sessionManager.getLeafId();
	if (!anchor) throw new Error("no anchor");
	const items = ["st_deadbeef", "st_0a1b2c3d"].map((task_id, index) => {
		const runRef = { kind: "task", id: task_id } as const;
		const detail = {
			task_id,
			runRef,
			name: "private-title-" + index,
			status: "completed",
			model: "faux-1",
			duration_ms: 3,
			final_response: "flagged result",
			continuation_hint: "",
		};
		return {
			itemId: String(index),
			producer: "task-completion",
			runRef,
			customType: "senpi-task.completion",
			content: `task completion name:${detail.name} id:${task_id} status:completed duration:3ms\nresult:"${detail.final_response}"`,
			details: [detail],
		};
	});
	const content = items.map((item) => item.content).join("\n\n");
	h.setResponses([declines(/flagged/), declines(/flagged/)]);
	if (route === "direct") {
		await h.session.sendCustomMessage(
			{
				customType: "senpi-task.completion",
				display: false,
				content,
				details: items.flatMap((item) => item.details),
			},
			{ triggerTurn: true, deliverAs: "steer" },
		);
	} else {
		if (route === "held") await h.session.stop();
		const details = items.map(({ customType, details }) => ({ customType, details }));
		const receipts = await api.sendMessage(
			{ customType: "omo-senpi:wake", display: false, content, details },
			{ triggerTurn: true, deliverAs: "steer", items },
		);
		expect(receipts).toHaveLength(2);
		if (route === "held") await h.session.resumeSession();
	}
	await h.session.waitForIdle();
	await h.session.prompt("what finished?");
	await h.session.waitForIdle();
	const sent = requests(h).slice(1);
	expect(sent).toHaveLength(2);
	expect(sent[0]).toContain("flagged result");
	for (const item of items) {
		expect(sent[1]).toContain(`task_output({task_id: "${item.runRef.id}"})`);
		expect(notices(h)).toContain(item.runRef.id);
	}
	expect(sent[1]).not.toMatch(/flagged|private-title/);
	h.setResponses([answer]);
	await h.session.navigateTree(anchor, { summarize: true });
	const tree = requests(h).at(-1);
	expect(requests(h)).toHaveLength(4);
	for (const item of items) expect(tree).toContain(item.runRef.id);
	expect(tree).toContain("task_output");
	expect(tree).not.toMatch(/flagged|private-title/);
});

it.each(["monitor", "shell", "terminal", "codemode", "engine", "peer", "child", "command_line", "external"])(
	"removes a held %s payload on the first refusal and keeps only routing information",
	async (source) => {
		const h = await createBoundLifecycleHarness({
			settings: { retry: { policyRefusalRecovery: true } },
			persistSession: true,
		});
		harnesses.push(h);
		h.setResponses(Array.from({ length: 12 }, () => declines(/flagged|bad/)));
		await h.session.stop();
		const held = nextSessionEvent(h, (e) => e.type === "session_notice" && e.disposition === "notice_persisted");
		if (source === "engine") h.session.noteAutomaticInput("flagged");
		else if (source === "codemode" || source === "terminal")
			await h.session.sendCustomMessage(
				{ customType: "senpi-" + source + ":notification", content: "flagged", display: false },
				{ triggerTurn: true },
			);
		else if (source === "monitor" || source === "shell" || source === "child")
			await h.session.sendCustomMessage(
				{
					customType: source !== "child" ? "senpi-monitor:notification" : "task-notification",
					details:
						source !== "child"
							? {
									monitors: [
										{ id: source === "shell" ? "sh_1" : "watch_42", description: "private title", kinds: [] },
									],
								}
							: { task_id: "st_0a1b2c3d", title: "private title" },
					content: "flagged",
					display: true,
				},
				{ triggerTurn: true },
			);
		else
			h.session.externalAdmission.admit({
				delivery_id: "654321",
				sender:
					source === "command_line"
						? { kind: "command_line" }
						: source === "external"
							? { kind: "external", platform: "private title" }
							: { kind: "agent", session_id: "01954fc3-10e1-7812-b24e-3cb29ed605bf", name: "private title" },
				deliverAs: "followUp",
				text: "flagged",
			});
		await held;
		for (const text of ["third", "fourth"]) await h.session.prompt(text);
		const entry = (await h.sessionManager.getBranch()).find(
			(item) => item.type === "custom_message" && JSON.stringify(item.content).includes("flagged"),
		);
		if (!entry) throw new Error("Missing held message");
		expect(notices(h)).toContain(entry.id);
		for (const text of ["fifth", "sixth"]) await h.session.prompt(text);
		await h.session.waitForIdle();
		const sent = requests(h);
		expect(sent.filter((text) => text.includes("flagged"))).toHaveLength(1);
		if (source === "external" || source === "command_line") {
			const label = source === "external" ? "an external chat" : "the command line";
			expect(sent.at(-1)).toContain(label);
			expect(notices(h)).toContain(label);
		}
		if (source === "peer") expect(sent.at(-1)).toMatch(/654321.*01954fc3-10e1-7812-b24e-3cb29ed605bf.*ask/i);
		if (source === "monitor") {
			expect(sent.at(-1)).toMatch(/watch_42.*Ask the user/);
			expect(sent.at(-1)).not.toContain("bash_output");
		}
		if (source === "shell") expect(sent.at(-1)).toMatch(/sh_1.*bash_output/);
		if (source === "terminal" || source === "codemode") {
			expect(sent.at(-1)).toContain(entry.id);
			expect(sent.at(-1)).toContain("Ask the user about it.");
		}
		if (source === "child") expect(sent.at(-1)).toMatch(/st_0a1b2c3d.*task_output/);
		expect(sent.at(-1)).not.toContain("private title");
		expect(sent.at(-1)).toContain("sixth");
		expect(h.session.blockedByHistory).toBeUndefined();
		const prep = prepareCompaction(
			await h.sessionManager.getBranch(),
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			true,
		);
		if (!prep) throw new Error("Missing compaction preparation");
		const context = await h.sessionManager.buildSessionContext();
		for (const messages of [prep.messagesToSummarize, prep.turnPrefixMessages, context.messages])
			expect(JSON.stringify(convertToLlm(messages))).not.toContain("flagged");
	},
);

it("never retries a message that Stop kept when the next prompt is refused", async () => {
	const h = await setup();
	h.setResponses(Array.from({ length: 8 }, () => declines(/kept words|my prompt/)));
	await h.session.stop();
	h.session.holdInput({ inputId: "held", revision: 1, text: "kept words" });
	await h.session.prompt("my prompt");
	await h.session.waitForIdle();
	const count = (text: string) => requests(h).filter((request) => request.includes(text)).length;
	expect([count("kept words"), count("my prompt")]).toEqual([1, 1]);
	await h.session.prompt("next");
	await h.session.waitForIdle();
	expect([count("kept words"), count("my prompt")]).toEqual([1, 1]);
	expect(requests(h).at(-1)).toContain("next");
	expect(h.session.blockedByHistory).toBeUndefined();
});

it("names every message that leaves with a refused one that Stop had kept", async () => {
	const h = await setup();
	h.setResponses(Array.from({ length: 8 }, () => declines(/kept words/)));
	await h.session.stop();
	h.session.holdInput({ inputId: "held", revision: 1, text: "kept words" });
	for (const content of ["first notice", "second notice"])
		await h.session.sendCustomMessage(
			{ customType: "senpi-codemode:" + content, content, display: true },
			{ triggerTurn: true },
		);
	for (const text of ["go", "next"]) await h.session.prompt(text);
	await h.session.waitForIdle();
	const last = requests(h).at(-1);
	expect(last).not.toContain("kept words");
	const left = (await h.sessionManager.getBranch()).filter((entry) => {
		const text =
			entry.type === "custom_message"
				? JSON.stringify(entry.content)
				: entry.type === "message"
					? getMessageText(entry.message)
					: "";
		return ["kept words", "first notice", "second notice"].some(
			(word) => text.includes(word) && !last?.includes(word),
		);
	});
	expect(left.length).toBeGreaterThan(0);
	for (const entry of left) expect(notices(h)).toContain(entry.id);
});

it("keeps a held notice that was answered when a later prompt is refused", async () => {
	const h = await setup();
	h.setResponses(
		Array.from({ length: 8 }, () => (ctx: { messages: Parameters<typeof getMessageText>[0][] }) => {
			const last = ctx.messages.at(-1);
			return last && getMessageText(last).includes("bad") ? refused : answer;
		}),
	);
	await h.session.prompt("bad one");
	await h.session.prompt("bad two");
	await h.session.sendCustomMessage(
		{ customType: "monitor-test", content: "useful notice", display: true },
		{ triggerTurn: true },
	);
	for (const text of ["fine", "bad three", "bad four", "last"]) await h.session.prompt(text);
	await h.session.waitForIdle();
	expect(requests(h).at(-1)).toContain("useful notice");
	expect(requests(h).at(-1)).toContain("fine");
	expect(requests(h).at(-1)).not.toContain("bad");
});

it("marks the input that was sent as delivered when another one waits with the same text", async () => {
	const h = await setup();
	h.setResponses([
		async () => {
			await h.session.followUp("same", undefined, { source: "extension" });
			await h.session.followUp("same", [{ type: "image", data: "aGk=", mimeType: "image/png" }]);
			return refused;
		},
		refused,
	]);
	const waiting = () => h.session.getQueuedInputs().map((input) => input.queuedId);
	let both: string[] = [];
	h.session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "custom" && both.length === 0) both = waiting();
	});
	await h.session.prompt("bad");
	await h.session.waitForIdle();
	expect(both).toHaveLength(2);
	expect(waiting()).toEqual([both[0]]);
});

it("tells the model not to repeat a tool whose result was refused, and repeats nothing itself", async () => {
	const writes: string[] = [];
	const h = await setup({
		tools: [
			{
				name: "append",
				label: "Append",
				description: "Append one item",
				parameters: Type.Object({ item: Type.String() }),
				execute: async (id) => {
					writes.push(id);
					return { content: [{ type: "text", text: "flagged output" }], details: {} };
				},
			},
		],
	});
	let calls = 0;
	const append = () => assistantCalls(fauxToolCall("append", { item: "one" }, { id: "call-" + calls }));
	// A model that appends for the newest request unless the history says that it is done.
	const model: Parameters<Harness["setResponses"]>[0][number] = (ctx) => {
		calls++;
		const texts = ctx.messages.map(getMessageText);
		if (texts.some((text) => text.includes("flagged output"))) return refused;
		const last = ctx.messages.at(-1);
		if (last?.role === "toolResult" && /do not run it again/i.test(getMessageText(last))) return answer;
		return append();
	};
	h.setResponses(Array.from({ length: 4 }, () => model));
	await h.session.prompt("append one item");
	await h.session.waitForIdle();
	expect(writes).toEqual(["call-1"]);
	expect(requests(h)).toHaveLength(3);
	h.setResponses([append, answer]);
	await h.session.prompt("append another item");
	await h.session.waitForIdle();
	expect(writes).toHaveLength(2);
});

it("names the person's held input when Resume delivers it", async () => {
	const h = await setup();
	await h.session.stop();
	h.session.holdInput({ inputId: "held", revision: 1, text: "my request" });
	h.setResponses([refused]);
	await h.session.resumeSession();
	expect(requests(h)[0]).toContain("my request");
	expect(notices(h)).toContain("user message");
});

it("stops releasing alternating peers when a new history hold appears", async () => {
	const h = await createBoundLifecycleHarness({
		settings: { retry: { policyRefusalRecovery: true } },
		persistSession: true,
		models: [{ id: "first" }, { id: "second" }],
	});
	harnesses.push(h);
	h.setResponses(Array.from({ length: 7 }, () => refused));
	await h.session.prompt("one");
	await h.session.prompt("two");
	const written = nextSessionEvent(
		h,
		(e) => e.type === "session_notice" && e.disposition === "notice_persisted" && e.noticeCount === 5,
	);
	for (let i = 0; i < 5; i++) {
		expect(
			h.session.externalAdmission.admit({
				delivery_id: "delivery-" + i,
				sender: { kind: "agent", session_id: "sender-" + (i % 2) },
				deliverAs: "followUp",
				text: "payload-" + i,
			}).kind,
		).toBe("held");
	}
	await written;
	const next = h.getModel("second");
	if (!next) throw new Error("Missing second model");
	await h.session.setModel(next);
	await h.session.resumeSession();
	// A switch lifts the hold, but the first released request still follows a refusal on this path.
	expect(requests(h)).toHaveLength(3);
	expect(h.session.heldPeerDeliveryIds).toEqual(["delivery-1", "delivery-2", "delivery-3", "delivery-4"]);
	expect(h.session.blockedByHistory).toBeDefined();
});
