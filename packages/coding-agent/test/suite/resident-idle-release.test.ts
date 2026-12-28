import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, getToolResult, getUserTexts, type Harness } from "./harness.ts";

/**
 * The idle path swaps the long strings of `agent.state.messages` for resident tokens and, with a
 * blob backing, spills them, so they leave memory whether or not the store ever evicted. Three
 * contracts follow from that:
 *
 * 1. Every reader that runs between two turns (`session.messages` and the estimators behind it,
 *    the session file's context) still reads text, never a resident sentinel, and the next
 *    provider request carries the same bytes as before the release.
 * 2. Tool-result text of at least 4 KiB goes too once it is older than the newest three user
 *    turns; inside that window it stays resident.
 * 3. An idle that releases nothing keeps the memoized materialized views instead of forcing the
 *    next read to rebuild them.
 */

const LARGE_ENTRY_PAYLOAD = "x".repeat(1024 * 1024);
/** 70 MiB of custom entries: past the store's 64 MiB budget, so eviction runs. */
const OVER_BUDGET_ENTRY_COUNT = 70;
const RESIDENT_BUDGET_BYTES = 64 * 1024 * 1024;
/** `RESIDENT_STRING_PREFIX` from session-resident-store.ts, as it survives JSON.stringify. */
const RESIDENT_TOKEN_MARKER = "senpi-resident-string";

function fillResidentStorePastBudget(harness: Harness): void {
	for (let index = 0; index < OVER_BUDGET_ENTRY_COUNT; index++) {
		harness.sessionManager.appendCustomEntry("large-metadata", { payload: `${index}:${LARGE_ENTRY_PAYLOAD}` });
	}
}

/** A tool whose result is exactly `text`. */
function textTool(name: string, text: string): AgentTool {
	return {
		name,
		label: name,
		description: `Returns ${text.length} characters`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text }], details: {} }),
	};
}

/** Subscribes to `agent_idle` before the turn starts, so nothing here polls or sleeps. */
async function promptUntilIdle(
	harness: Harness,
	text: string,
	responses: FauxResponseStep[] = [fauxAssistantMessage("ack")],
): Promise<void> {
	const idle = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_idle") return;
			unsubscribe();
			resolve();
		});
	});
	harness.setResponses(responses);
	await harness.session.prompt(text);
	await idle;
}

describe("resident store idle release", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("session.messages holds real text after agent_idle", async () => {
		// Given: a persisted session whose store has spilled past its budget.
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		fillResidentStorePastBudget(harness);
		const large = "u".repeat(40 * 1024);

		// When: a turn runs to completion and the session settles.
		await promptUntilIdle(harness, large);

		// Then: the settled transcript reads as text for every consumer.
		expect(harness.events.filter((event) => event.type !== "session_lifecycle").at(-1)?.type).toBe("agent_idle");
		expect(getUserTexts(harness)).toContain(large);
		expect(JSON.stringify(harness.session.messages)).not.toContain(RESIDENT_TOKEN_MARKER);
	});

	it("idle releases strings the store never evicted, and readers and the next request get the same bytes", async () => {
		// Given: a persisted session whose first turn read a 40 KiB and an 8 KiB tool result, far below the store's budget.
		const big = "b".repeat(40 * 1024);
		const medium = "m".repeat(8 * 1024);
		const harness = await createHarness({
			persistSession: true,
			tools: [textTool("big", big), textTool("medium", medium)],
		});
		harnesses.push(harness);
		const requests: unknown[][] = [];
		const answer: FauxResponseStep = (context) => {
			requests.push(JSON.parse(JSON.stringify(context.messages)) as unknown[]);
			return fauxAssistantMessage("ack");
		};
		await promptUntilIdle(harness, "read both", [
			fauxAssistantMessage([fauxToolCall("big", {}), fauxToolCall("medium", {})], { stopReason: "toolUse" }),
			answer,
		]);
		// The request that first carried both results, before any idle release.
		const firstTurn = requests[0] ?? [];
		await promptUntilIdle(harness, "second", [answer]);
		await promptUntilIdle(harness, "third", [answer]);

		// Then: the 40 KiB result left the runtime messages; the 8 KiB one is still within the newest three user turns.
		const heldAfterThird = JSON.stringify(harness.agent.state.messages);
		expect(heldAfterThird).not.toContain(big);
		expect(heldAfterThird).toContain(medium);

		// When: a fourth user turn moves the first one out of that window.
		await promptUntilIdle(harness, "fourth", [answer]);

		// Then: both results left the runtime messages, although the store never evicted.
		const held = JSON.stringify(harness.agent.state.messages);
		expect(held).not.toContain(big);
		expect(held).not.toContain(medium);
		expect(held).toContain(RESIDENT_TOKEN_MARKER);
		// The session's mirror, which shared the 8 KiB result with the agent, holds neither string; checked before any
		// read hydrates the runtime messages, whose values the mirror shares again.
		const mirror = JSON.stringify(harness.sessionManager.getBranchStructure());
		expect(mirror).not.toContain(big);
		expect(mirror).not.toContain(medium);
		const mediumResult = harness.agent.state.messages.find(
			(message) => message.role === "toolResult" && message.toolName === "medium",
		);
		const mediumEntryId = mediumResult && harness.sessionManager.getMessageEntryPosition(mediumResult)?.entryId;
		const peeked = mediumEntryId === undefined ? undefined : harness.sessionManager.peekEntry(mediumEntryId);
		expect(peeked?.type === "message" ? getMessageText(peeked.message) : undefined).toBe(medium);
		// Every reader still gets the text: the session's messages and the context built from the session's entries.
		expect(getMessageText(getToolResult(harness, "big"))).toBe(big);
		expect(getMessageText(getToolResult(harness, "medium"))).toBe(medium);
		const entriesContext = JSON.stringify((await harness.sessionManager.buildSessionContext()).messages);
		expect(entriesContext).not.toContain(RESIDENT_TOKEN_MARKER);
		expect(entriesContext).toContain(medium);

		// And the next provider request carries the first turn byte for byte as it did before any release.
		await promptUntilIdle(harness, "fifth", [answer]);
		const nextRequest = requests.at(-1) ?? [];
		expect(JSON.stringify(nextRequest.slice(0, firstTurn.length))).toBe(JSON.stringify(firstTurn));
	});

	it("idle keeps the materialized views when nothing was evicted", async () => {
		// Given: a persisted session small enough that the store never spilled.
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const dropMaterializedCaches = vi.spyOn(harness.sessionManager, "dropMaterializedCaches");

		// When: a turn runs to completion and the session settles.
		await promptUntilIdle(harness, "hello");

		// Then: nothing was released, because nothing would have been freed.
		expect(harness.sessionManager.getResidentStoreStats().evictedCount ?? 0).toBe(0);
		expect(dropMaterializedCaches).not.toHaveBeenCalled();
	});

	// senpi#3968: a reopened session's long strings stay in its file, so a view that read them holds their only copy.
	it("idle releases the views of a reopened session whose strings stay on disk", async () => {
		// Given: a persisted session reopened from its file, with a prompt long enough to be paged.
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		await promptUntilIdle(harness, "p".repeat(4 * 1024));
		const sessionFile = harness.sessionManager.getSessionFile();
		if (sessionFile === undefined) throw new Error("the session should have a file");
		harness.sessionManager.setSessionFile(sessionFile);
		expect(harness.sessionManager.getResidentStoreStats().pagedCount ?? 0).toBeGreaterThan(0);
		const dropMaterializedCaches = vi.spyOn(harness.sessionManager, "dropMaterializedCaches");

		// When: a turn runs to completion and the session settles.
		await promptUntilIdle(harness, "hello");

		// Then: the views are released although nothing was evicted.
		expect(harness.sessionManager.getResidentStoreStats().evictedCount ?? 0).toBe(0);
		expect(dropMaterializedCaches.mock.calls.length).toBeGreaterThan(0);
	});

	it("idle releases the views once the store has evicted", async () => {
		// Given: a persisted session whose store has spilled past its budget.
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		fillResidentStorePastBudget(harness);
		const dropMaterializedCaches = vi.spyOn(harness.sessionManager, "dropMaterializedCaches");

		// When: a turn runs to completion and the session settles.
		await promptUntilIdle(harness, "hello");

		// Then: the views are released and the store stays inside its budget.
		expect(dropMaterializedCaches.mock.calls.length).toBeGreaterThan(0);
		expect(harness.sessionManager.getResidentStoreStats().blobBytes).toBeLessThanOrEqual(RESIDENT_BUDGET_BYTES);
	});
});
