// senpi#10102. Unanswered inputs leave together, even across session boundaries.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getMessageText, type Harness, type HarnessOptions } from "../harness.ts";
import { createBoundLifecycleHarness, nextSessionEvent } from "../lifecycle-test-harness.ts";

const refused = fauxAssistantMessage("", {
	stopReason: "error",
	stopDetails: { type: "refusal" },
	errorMessage: "Provider policy",
});
const timedOut = fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Request timed out." });
const answer = fauxAssistantMessage("fine");
type Step = Parameters<Harness["setResponses"]>[0][number];
const classify: Step = (context) =>
	context.messages.some((message) => /flagged|bad/.test(getMessageText(message))) ? refused : answer;
const steps = Array.from({ length: 30 }, () => classify);
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function open(options: HarnessOptions = {}) {
	const h = await createBoundLifecycleHarness({
		persistSession: true,
		...options,
		settings: { ...options.settings, retry: { policyRefusalRecovery: true, ...options.settings?.retry } },
	});
	harnesses.push(h);
	h.setResponses(steps);
	return h;
}

const requests = (h: Harness) => h.faux.getCallLog().map((c) => c.context.messages.map(getMessageText).join("\n"));
const carrying = (h: Harness, word: string) => requests(h).filter((text) => text.includes(word)).length;

async function say(h: Harness, ...texts: string[]) {
	for (const text of texts) await h.session.prompt(text);
	await h.session.waitForIdle();
}

/** Two declined prompts hold automatic work, then `word` waits for the person's next prompt. */
async function holdNotice(h: Harness, word: string) {
	await say(h, "bad one", "bad two");
	const held = nextSessionEvent(h, (e) => e.type === "session_notice" && e.disposition === "notice_persisted");
	h.session.noteAutomaticInput(word);
	await held;
}

async function reopen(h: Harness) {
	const file = h.sessionManager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	h.session.dispose();
	return open({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
}

it("leaves on the first refusal and stays out after reopening", async () => {
	const first = await open();
	await holdNotice(first, "flagged");
	await say(first, "go");
	const h = await reopen(first);
	h.setResponses([
		async (...args) => {
			await h.session.followUp("waiting");
			return typeof classify === "function" ? classify(...args) : classify;
		},
		...steps,
	]);
	await say(h, "later", "last");
	expect(carrying(first, "flagged") + carrying(h, "flagged")).toBe(1);
	expect(requests(h).at(-1)).toContain("last");
	expect(h.session.blockedByHistory).toBeUndefined();
});

it("leaves after its second refusal when the first one was recorded before this version", async () => {
	const first = await open({ settings: { retry: { policyRefusalRecovery: false } } });
	await holdNotice(first, "flagged");
	await say(first, "go");
	expect(
		(await first.sessionManager.getBranch()).some((e) => e.type === "custom" && e.customType === "policy-refusal"),
	).toBe(false);
	const h = await reopen(first);
	h.setResponses([
		async (...args) => {
			await h.session.followUp("waiting");
			return typeof classify === "function" ? classify(...args) : classify;
		},
		...steps,
	]);
	await say(h, "later", "last");
	expect(carrying(first, "flagged") + carrying(h, "flagged")).toBe(2);
	expect(h.session.blockedByHistory).toBeUndefined();
});

it("stays after an answer when the session was opened again", async () => {
	const first = await open();
	await holdNotice(first, "useful");
	await say(first, "accepted");
	const h = await reopen(first);
	await say(h, "bad four", "last");
	expect(requests(h).at(-1)).toContain("useful");
});

it("removes a prompt and the message that joined it when the retry after a timeout is refused", async () => {
	const h = await open({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } } });
	await holdNotice(h, "useful");
	let joined: Promise<unknown> | undefined;
	h.session.subscribe((event) => {
		if (event.type === "agent_start") joined ??= h.session.steer("joined");
	});
	h.setResponses([timedOut, ...steps]);
	await say(h, "flagged prompt");
	await joined;
	await say(h, "later", "last");
	expect(carrying(h, "flagged prompt")).toBe(2);
	expect(requests(h).at(-1)).not.toMatch(/flagged|joined|useful/);
	expect(h.session.blockedByHistory).toBeUndefined();
});

it.each(["flagged", "useful"])("decides about a %s message apart from a declined tool result", async (word) => {
	const h = await open({
		tools: [
			{
				name: "look",
				label: "Look",
				description: "Look",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "tool output" }], details: {} }),
			},
		],
	});
	// The earlier refusals limit automatic work, but the accepted tool step protects its inputs
	// until a second consecutive refusal.
	await holdNotice(h, word);
	h.setResponses([fauxAssistantMessage(fauxToolCall("look", {}), { stopReason: "toolUse" }), refused, ...steps]);
	await say(h, "use it");
	expect(requests(h)).toHaveLength(4);
	await say(h, "later", "last");
	expect(requests(h).at(-2)).toContain(word);
	expect(carrying(h, "tool output")).toBe(1);
	expect(requests(h).at(-1)?.includes(word)).toBe(word === "useful");
	expect(h.session.blockedByHistory).toBeUndefined();
});

it("keeps a declined held message out of a compaction summary", async () => {
	const h = await open({ settings: { compaction: { keepRecentTokens: 128 } } });
	for (const index of [1, 2, 3]) await say(h, `past ${index} ${"x".repeat(18_000)}`);
	await holdNotice(h, "flagged " + "x".repeat(20_000));
	await say(h, "go");
	let summarized = false;
	h.setResponses(
		Array.from({ length: 30 }, (): Step => (context, ...rest) => {
			const input = context.messages.at(-1);
			const text = input ? getMessageText(input) : "";
			if (!/<conversation>|# Conversation/.test(text))
				return typeof classify === "function" ? classify(context, ...rest) : classify;
			summarized ||= text.includes("flagged");
			return fauxAssistantMessage(text.includes("flagged") ? "summary of flagged" : "summary");
		}),
	);
	await h.session.compact();
	expect(summarized).toBe(false);
	await say(h, "later", "last");
	expect(requests(h).at(-1)).not.toContain("flagged");
	expect(h.session.blockedByHistory).toBeUndefined();
});

// senpi#10102. The first prompt survives a mid-turn compaction as a copy on the summary.
it("removes a pinned prompt when the provider accepts the tool call but refuses both later requests", async () => {
	const h = await open({
		tools: [
			{
				name: "look",
				label: "Look",
				description: "Look",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "result" }], details: {} }),
			},
		],
		extensionFactories: [
			(pi) => {
				pi.on("turn_end", (event) => {
					if (!event.toolResults.length) return;
					return {
						entries: [
							{ type: "compaction", summary: "work in progress", firstKeptEntryId: event.messageEntryId },
						],
					};
				});
			},
		],
	});
	h.setResponses([fauxAssistantMessage(fauxToolCall("look", {}), { stopReason: "toolUse" }), ...steps]);
	await say(h, "flagged task");
	expect(requests(h)).toHaveLength(3);
	expect(carrying(h, "flagged task")).toBe(3);
	expect(requests(h)[2]).toContain("The tool ran.");
	expect(h.session.blockedByHistory).toBeDefined();
	const restored = await reopen(h);
	await say(restored, "fresh");
	expect(requests(restored)[0]).not.toContain("flagged task");
	// The summary was written inside the removed turn and nothing came before it.
	expect(requests(restored)[0]).not.toContain("work in progress");
	expect(requests(restored)[0]).toContain("The removed turn was the first of this conversation.");
	expect(requests(restored)[0]).toContain("fresh");
	expect(restored.session.blockedByHistory).toBeUndefined();
});
