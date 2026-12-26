import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { forgetGoalBranchFacts, readGoalBranchFacts } from "../../src/core/extensions/builtin/goal/branch-facts.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { TURN_DEADLINE_ENTRY_TYPE } from "../../src/core/turn-deadline.ts";

const DEADLINE_STOP = { kind: "inactivity", limitMs: 120_000, elapsedMs: 120_000, at: 0 };

// senpi#9607: the remembered facts must never outlive the branch they describe.
describe("readGoalBranchFacts", () => {
	const sessions: SessionManager[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) session.dispose();
	});

	function savedSession(): SessionManager {
		const dir = makeTempDir(join(tmpdir(), "goal-branch-facts-"));
		const session = SessionManager.create(dir, join(dir, "sessions"));
		sessions.push(session);
		say(session, "hello");
		session.appendMessage(fauxAssistantMessage("hi"));
		return session;
	}

	function say(session: SessionManager, content: string): string {
		return session.appendMessage({ role: "user", content, timestamp: 1 });
	}

	function todo(session: SessionManager, ...open: string[]): string {
		return session.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "todo",
			content: [{ type: "text", text: "ok" }],
			details: { phases: [{ name: "Build", tasks: open.map((content) => ({ content, status: "pending" })) }] },
			isError: false,
			timestamp: 1,
		});
	}

	async function openTasks(session: SessionManager): Promise<string[]> {
		const { todo: state } = await readGoalBranchFacts(session);
		return state.phases.flatMap((phase) => phase.tasks.map((task) => task.content));
	}

	/** Holds the next branch read's real answer back until the returned function runs. */
	function holdNextBranchRead(session: SessionManager): () => void {
		const released = Promise.withResolvers<void>();
		const getBranch = session.getBranch.bind(session);
		vi.spyOn(session, "getBranch").mockImplementationOnce(async (...args) => {
			const entries = await getBranch(...args);
			await released.promise;
			return entries;
		});
		return released.resolve;
	}

	it("follows appended entries without reading the branch again", async () => {
		const session = savedSession();
		todo(session, "parse");
		expect(await openTasks(session)).toEqual(["parse"]);
		const branchReads = vi.spyOn(session, "getBranch");

		todo(session, "wire");
		session.appendCustomEntry(TURN_DEADLINE_ENTRY_TYPE, DEADLINE_STOP);
		session.appendMessage(fauxAssistantMessage("stopped"));
		expect(await openTasks(session)).toEqual(["wire"]);
		expect((await readGoalBranchFacts(session)).deadlineStop).toEqual(DEADLINE_STOP);

		session.appendMessage(fauxAssistantMessage("still stopped"));
		expect((await readGoalBranchFacts(session)).deadlineStop).toEqual(DEADLINE_STOP);

		say(session, "go on");
		expect((await readGoalBranchFacts(session)).deadlineStop).toBeUndefined();
		expect(await openTasks(session)).toEqual(["wire"]);
		expect(branchReads).not.toHaveBeenCalled();
	});

	it("answers for the branch the session moved to, and again after moving back", async () => {
		const session = savedSession();
		const first = todo(session, "first plan");
		const second = todo(session, "second plan");
		expect(await openTasks(session)).toEqual(["second plan"]);

		session.branch(first);
		expect(await openTasks(session)).toEqual(["first plan"]);
		say(session, "another way");
		todo(session, "third plan");
		expect(await openTasks(session)).toEqual(["third plan"]);

		session.branch(second);
		expect(await openTasks(session)).toEqual(["second plan"]);
	});

	it("shows after a compaction what the branch shows", async () => {
		const session = savedSession();
		todo(session, "summarized away");
		const kept = say(session, "next topic");
		session.appendMessage(fauxAssistantMessage("sure"));
		expect(await openTasks(session)).toEqual(["summarized away"]);

		session.appendCompaction("summary", kept, 1000);
		session.appendMessage(fauxAssistantMessage("after the compaction"));

		const shown = JSON.stringify(await session.getBranch());
		expect(shown).not.toContain("summarized away");
		expect(await openTasks(session)).toEqual([]);
	});

	it("reads the branch again when the session moved off a compaction", async () => {
		const session = savedSession();
		todo(session, "summarized away");
		const kept = say(session, "next topic");
		const leaf = session.appendMessage(fauxAssistantMessage("sure"));
		expect(await openTasks(session)).toEqual(["summarized away"]);

		session.appendCompaction("summary", kept, 1000);
		session.branch(leaf);
		const branchReads = vi.spyOn(session, "getBranch");
		await openTasks(session);
		expect(branchReads).toHaveBeenCalledTimes(1);
	});

	it("sees what another process wrote once the session loads it", async () => {
		const session = savedSession();
		todo(session, "ours");
		expect(await openTasks(session)).toEqual(["ours"]);
		const file = session.getSessionFile();
		if (file === undefined) throw new Error("the session must be saved");

		const line = {
			type: "custom",
			id: "0ther001",
			parentId: session.getLeafId(),
			timestamp: "2026-12-24T00:00:00.000Z",
			customType: TURN_DEADLINE_ENTRY_TYPE,
			data: DEADLINE_STOP,
		};
		appendFileSync(file, `${JSON.stringify(line)}\n`);
		session.reloadFromDisk();

		expect((await readGoalBranchFacts(session)).deadlineStop).toEqual(DEADLINE_STOP);
		expect(await openTasks(session)).toEqual(["ours"]);
	});

	it("reads the branch again in a session forked at the same entry", async () => {
		const session = savedSession();
		todo(session, "summarized away");
		const kept = say(session, "next topic");
		session.appendMessage(fauxAssistantMessage("sure"));
		session.appendCompaction("summary", kept, 1000);
		const leaf = session.appendMessage(fauxAssistantMessage("after the compaction"));
		expect(await openTasks(session)).toEqual([]);
		const entryCount = session.getEntryCount();

		await session.createBranchedSession(leaf);
		expect([session.getLeafId(), session.getEntryCount()]).toEqual([leaf, entryCount]);
		expect(JSON.stringify(await session.getBranch())).toContain("summarized away");
		expect(await openTasks(session)).toEqual(["summarized away"]);
	});

	it("keeps a pair of reads right when entries arrive between them", async () => {
		const session = savedSession();
		todo(session, "before");
		const early = readGoalBranchFacts(session);
		todo(session, "after");
		const late = readGoalBranchFacts(session);
		await Promise.all([early, late]);

		expect(await openTasks(session)).toEqual(["after"]);
	});

	it("does not keep or return what a read found before the facts were forgotten", async () => {
		const session = savedSession();
		const planned = todo(session, "summarized away");
		const kept = say(session, "next topic");
		session.appendMessage(fauxAssistantMessage("sure"));
		session.appendCompaction("summary", kept, 1000);
		const leaf = session.appendMessage(fauxAssistantMessage("after the compaction"));
		const release = holdNextBranchRead(session);
		const overtaken = openTasks(session);

		// Moving to a summarized entry and back shows the summarized entries again, at the same leaf.
		for (const target of [planned, leaf]) {
			session.branch(target);
			forgetGoalBranchFacts(session);
		}
		release();

		expect(JSON.stringify(await session.getBranch())).toContain("summarized away");
		expect(await overtaken).toEqual(["summarized away"]);
		expect(await openTasks(session)).toEqual(["summarized away"]);
	});

	it("answers for the present branch when an older read resolves last", async () => {
		const session = savedSession();
		todo(session, "before");
		const release = holdNextBranchRead(session);
		const older = readGoalBranchFacts(session);
		todo(session, "after");
		session.appendCustomEntry(TURN_DEADLINE_ENTRY_TYPE, DEADLINE_STOP);
		const newer = await readGoalBranchFacts(session);
		release();

		expect(await older).toEqual(newer);
		expect(newer.deadlineStop).toEqual(DEADLINE_STOP);
		const entryReads = vi.spyOn(session, "getEntry");
		expect(await readGoalBranchFacts(session)).toEqual(newer);
		expect(entryReads).not.toHaveBeenCalled();
	});
});
