import { readFileSync, writeFileSync } from "node:fs";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness } from "../harness.ts";

// senpi#10024: a session that was ended in a turn reopened slowly: for every delivery the cut run had consumed, the restore walked the
// whole history from its first entry. 156 deliveries over 288 MB kept a terminal at "Startup is still in progress" for
// ten minutes.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OLDER = 400;

/** A session cut in a run that had consumed `deliveries` messages; each was followed by a call that never got its result. */
async function cutSession(deliveries: number) {
	const base = await createHarness({ persistSession: true });
	cleanups.push(base.cleanup);
	const saved = base.sessionManager;
	for (let index = 0; index < OLDER; index++) {
		saved.appendMessage({ role: "user", content: `question ${index}`, timestamp: index });
		saved.appendMessage(fauxAssistantMessage(`answer ${index}`));
	}
	const answered: AssistantMessage = fauxAssistantMessage([fauxToolCall("read", { path: "a" }, { id: "answered" })]);
	saved.appendMessage(answered);
	saved.appendMessage({
		role: "toolResult",
		toolCallId: "answered",
		toolName: "read",
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: 1,
	});
	for (let index = 0; index < deliveries; index++) {
		const ticketId = `ticket-${index}`;
		const entryId = saved.appendCustomMessageEntry("peer", `message ${index}`, true, { ticketId });
		saved.appendCustomEntry("work-custody", {
			sessionId: saved.getSessionId(),
			id: `delivery-${index}`,
			key: `delivery:${index}`,
			kind: "background",
			state: "consumed",
			ticketId,
			runId: "cut-run",
			transcriptEntryId: entryId,
		});
		saved.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "x" }, { id: `call-${index}` })]));
	}
	const file = saved.getSessionFile();
	if (!file) throw new Error("the session has no file");
	return { base, file };
}

function resultsOf(entries: readonly SessionEntry[]): Array<{ readonly call: string; readonly cut: boolean }> {
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult"
			? [{ call: entry.message.toolCallId, cut: entry.message.isError }]
			: [],
	);
}

it.each([1, 30])(
	"reads only the cut part of the history when a run with %i consumed deliveries was cut",
	async (count) => {
		const { base, file } = await cutSession(count);
		const wholeWalks = vi.spyOn(SessionManager.prototype, "entries");
		let visited = 0;
		const walkHistory = SessionManager.prototype.walkHistory;
		vi.spyOn(SessionManager.prototype, "walkHistory").mockImplementation(function (this: SessionManager, walk, take) {
			return walkHistory.call(this, walk, (entry) => {
				visited++;
				return take(entry);
			});
		});
		const h = await createHarness({
			siblingOf: base,
			sessionManager: SessionManager.open(file),
			sessionStartEvent: { type: "session_start", reason: "resume", attended: true },
		});
		cleanups.push(h.cleanup);
		wholeWalks.mockClear();
		visited = 0;
		await h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });

		expect(wholeWalks).not.toHaveBeenCalled();
		expect(visited).toBeLessThan(OLDER);
		const entries = await h.sessionManager.getEntries();
		const calls = Array.from({ length: count }, (_, index) => ({ call: `call-${index}`, cut: true }));
		expect(resultsOf(entries)).toEqual([{ call: "answered", cut: false }, ...calls]);
		const cutRuns = entries.filter((entry) => entry.type === "custom" && entry.customType === "interrupted-run");
		expect(cutRuns).toHaveLength(count);
		expect(h.session.holds.map((hold) => hold.key)).toContain("interrupted-run");
	},
);

it("takes the first of two entries with the same id for the cut, and reads the history once for it", async () => {
	const { base, file } = await cutSession(2);
	// Old files hold an id more than once: here both consumed deliveries stand under the first one's.
	const [first, second] = SessionManager.open(file)
		.getBranchStructure()
		.filter((entry) => entry.type === "custom_message")
		.map((entry) => entry.id);
	if (first === undefined || second === undefined) throw new Error("the session holds no deliveries");
	writeFileSync(file, readFileSync(file, "utf8").replaceAll(second, first));
	const wholeWalks = vi.spyOn(SessionManager.prototype, "entries");
	const h = await createHarness({
		siblingOf: base,
		sessionManager: SessionManager.open(file),
		sessionStartEvent: { type: "session_start", reason: "resume", attended: true },
	});
	cleanups.push(h.cleanup);
	wholeWalks.mockClear();
	await h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });

	expect(wholeWalks).toHaveBeenCalledTimes(1);
	expect(resultsOf(await h.sessionManager.getEntries())).toEqual([
		{ call: "answered", cut: false },
		{ call: "call-0", cut: true },
		{ call: "call-1", cut: true },
	]);
});
