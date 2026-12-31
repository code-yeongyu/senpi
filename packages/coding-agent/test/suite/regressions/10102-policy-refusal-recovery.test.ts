import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
	type SDKMessage,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

// senpi#10102. Inspect the requests themselves, including the next request after a refusal.
const harnesses: Harness[] = [];
afterEach(() => {
	resetSdkBoundary();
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

it.each([
	["", undefined],
	[", also behind an extension's reminder", "a reminder"],
])("retires a refused tool batch and resumes its unanswered request without the result or an orphan call%s", async (_, reminder) => {
	const tool: AgentTool = {
		name: "inspect",
		label: "Inspect",
		description: "Read the fixture",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: marker }], details: {} }),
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
	h.setResponses([fauxAssistantMessage(fauxToolCall("inspect", {}), { stopReason: "toolUse" }), classify, classify]);
	await h.session.prompt("review the file");
	await h.session.waitForIdle();
	expect(calls(h)[1]?.text).toContain(marker);
	expect(h.faux.getCallLog()[2]?.context.messages.map(getMessageText)).toEqual(["review the file", ...(reminder ? [reminder] : [])]);
	expect(notices(h)).toMatch(/tool result.*inspect/i);
	expect(notices(h)).not.toMatch(/user message/i);
	expect(getAssistantTexts(h)).toEqual(["finished"]);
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

it("continues queued work after the subscription SDK ends a request with model_refusal_no_fallback", async () => {
	const h = await setup();
	overrideSdkBoundary({
		query: () => ({
			async *[Symbol.asyncIterator]() {
				yield {
					type: "system",
					subtype: "model_refusal_no_fallback",
					original_model: "faux-1",
					request_id: "refused",
					uuid: "00000000-0000-0000-0000-000000000001",
					session_id: "subscription-test",
					api_refusal_category: "cyber",
					api_refusal_explanation: "Provider policy",
					content: "Provider policy",
				} as SDKMessage;
			},
			async interrupt() {},
			close() {},
		}),
	});
	const result = await streamAnthropicSubscription(
		{ ...h.getModel(), provider: "anthropic-subscription", api: "claude-sdk-oauth" },
		{ messages: [] },
		{ cwd: h.tempDir },
	).result();
	expect(result.stopDetails?.type).toBe("refusal");
	h.setResponses([
		async () => {
			await h.session.followUp("new work");
			return result;
		},
		answered,
	]);
	await h.session.prompt("first");
	await h.session.waitForIdle();
	expect(calls(h).at(-1)?.text).toBe("new work");
	expect(notices(h)).toMatch(/removed/i);
	expect(h.session.holds).toEqual([]);
});
