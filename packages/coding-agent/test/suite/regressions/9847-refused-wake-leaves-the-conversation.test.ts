import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareBranchEntries } from "../../../src/core/compaction/branch-summarization.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#9847: an unattended session is woken by messages an extension sends. When the provider refused such a turn, the
// cleanup of senpi#7989 took the turn to begin at the last message a person wrote: it removed that task and left the
// refused wake in. After a compaction it failed on the task the compaction carries, and removed nothing.
const refusal = () =>
	fauxAssistantMessage("", {
		stopReason: "error",
		errorMessage: "The model refused",
		stopDetails: { type: "refusal" as const },
	});

type Response = Parameters<Harness["setResponses"]>[0][number];

const harnesses: Harness[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

afterEach(() => {
	vi.restoreAllMocks();
	process.off("unhandledRejection", onUnhandled);
	unhandled.length = 0;
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

async function sessionWithTask(...responses: Response[]): Promise<Harness> {
	process.on("unhandledRejection", onUnhandled);
	const harness = await createHarness({
		persistSession: true,
		settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
	});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("step one"), ...responses]);
	await harness.session.prompt("the task");
	return harness;
}

async function wake(harness: Harness, content: string): Promise<void> {
	await harness.session.sendCustomMessage({ customType: "wake", content, display: false }, { triggerTurn: true });
	await harness.session.waitForIdle();
}

const requestTexts = (harness: Harness) =>
	harness.faux.getCallLog().map((call) => call.context.messages.map((message) => getMessageText(message)));

async function reopened(harness: Harness): Promise<string[]> {
	const file = harness.sessionManager.getSessionFile();
	if (!file) throw new Error("expected a session file");
	return (await SessionManager.open(file).buildSessionContext()).messages.map((message) => getMessageText(message));
}

describe("a refused turn that a wake started (senpi#9847)", () => {
	it("leaves the conversation alone, and the task stays", async () => {
		const harness = await sessionWithTask(refusal(), fauxAssistantMessage("fine again"));

		await wake(harness, "flagged wake");
		await wake(harness, "harmless wake");

		expect(requestTexts(harness).at(-1)).toEqual(["the task", "step one", "harmless wake"]);
		expect(await reopened(harness)).toEqual(["the task", "step one", "harmless wake", "fine again"]);
	});

	it("leaves the conversation after a compaction too, without an unhandled rejection", async () => {
		const harness = await sessionWithTask(refusal(), fauxAssistantMessage("fine again"));
		const kept = harness.sessionManager.getLeafId();
		if (kept === null) throw new Error("expected a leaf");
		harness.sessionManager.appendCompaction("earlier work", kept, 100);
		await harness.session.refreshContext();

		await wake(harness, "flagged wake");
		await wake(harness, "harmless wake");

		const last = requestTexts(harness).at(-1) ?? [];
		expect(last).toContain("the task");
		expect(last).toContain("harmless wake");
		expect(last).not.toContain("flagged wake");
		expect(await reopened(harness)).not.toContain("flagged wake");
		expect(unhandled).toEqual([]);
	});

	it.each([
		{ name: "a provider error", stopReason: "error" as const, errorMessage: "529 overloaded" },
		{ name: "an abort", stopReason: "aborted" as const, errorMessage: "Request was aborted" },
	])("takes a person's message with it that met $name before the wake", async ({ stopReason, errorMessage }) => {
		const refuseFlagged: Response = (context) =>
			context.messages.some((message) => getMessageText(message) === "flagged request")
				? refusal()
				: fauxAssistantMessage("fine again");
		const harness = await sessionWithTask(
			fauxAssistantMessage("", { stopReason, errorMessage }),
			refuseFlagged,
			refuseFlagged,
			refuseFlagged,
		);
		await harness.session.prompt("flagged request");

		await wake(harness, "first wake");
		await wake(harness, "second wake");
		await harness.session.prompt("a new question");

		const conversation = ["the task", "step one", "second wake", "fine again", "a new question"];
		expect(requestTexts(harness).at(-1)).toEqual(conversation);
		expect(await reopened(harness)).toEqual([...conversation, "fine again"]);
		expect(harness.session.holds).toEqual([]);
	});

	it("takes tool calls of the refused turn with it, and a message sent inside a turn opens none", async () => {
		const harness = await sessionWithTask(
			fauxAssistantMessage([fauxToolCall("missing-tool", {})], { stopReason: "toolUse" }),
			refusal(),
			fauxAssistantMessage("fine again"),
		);

		// senpi#10102 retains completed calls by default. This test covers the original whole-turn removal.
		harness.session.settingsManager.applyOverrides({ retry: { policyRefusalRecovery: false } });
		await wake(harness, "flagged wake");
		await wake(harness, "harmless wake");

		expect(requestTexts(harness).at(-1)).toEqual(["the task", "step one", "harmless wake"]);
	});

	// The run reported on senpi#9570: one typed prompt, turns only wakes started, then a content filter.
	it("leaves the turns earlier wakes completed, tool calls included", async () => {
		const toolTurn = [
			fauxAssistantMessage([fauxToolCall("missing-tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("file written"),
		];
		const harness = await sessionWithTask(
			...toolTurn,
			...toolTurn,
			{ ...fauxAssistantMessage("", { stopReason: "error" }), rawStopReason: "content_filter" },
			fauxAssistantMessage("fine again"),
		);
		await wake(harness, "continue 1");
		await wake(harness, "continue 2");
		const before = harness.session.messages.map((message) => getMessageText(message));

		await wake(harness, "flagged wake");
		await wake(harness, "harmless wake");

		expect(before.filter((text) => text === "file written")).toHaveLength(2);
		expect(requestTexts(harness).at(-1)).toEqual([...before, "harmless wake"]);
	});

	it("leaves the next request also when removing it cannot be recorded", async () => {
		const harness = await sessionWithTask(refusal(), fauxAssistantMessage("fine again"));
		vi.spyOn(harness.sessionManager, "appendContextEdit").mockImplementation(() => {
			throw new Error("cannot be recorded");
		});

		await wake(harness, "flagged wake");
		await wake(harness, "harmless wake");

		expect(requestTexts(harness).at(-1)).toEqual(["the task", "step one", "harmless wake"]);
		expect(unhandled).toEqual([]);
		// Nothing marks the refused turn in this file, as in one an earlier version left stuck.
		expect(await reopened(harness)).toEqual(["the task", "step one", "harmless wake", "fine again"]);
	});

	it("is left out of a branch summary, and the task is in it", async () => {
		const harness = await sessionWithTask(refusal());
		await wake(harness, "flagged wake");

		const texts = prepareBranchEntries(await harness.sessionManager.getBranch()).messages.map((message) =>
			getMessageText(message),
		);

		expect(texts).toEqual(["the task", "step one"]);
	});

	it("holds automatic turns once two different wakes in a row are refused", async () => {
		const harness = await sessionWithTask(refusal(), refusal());

		await wake(harness, "flagged wake");
		await wake(harness, "another wake");

		expect(harness.eventsOfType("agent_end").at(-1)?.failure).toMatchObject({ category: "policy_refusal" });
		expect(harness.session.holds.map((hold) => hold.kind)).toContain("blocked_by_history");
	});
});
