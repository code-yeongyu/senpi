import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import {
	loadEntriesFromFileAsync,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../../../src/core/session-manager.ts";
import { admitExternalMessage } from "../../../src/modes/rpc/admit-external-message-command.ts";
import { answerGetEntries } from "../../../src/modes/rpc/get-entries-command.ts";
import { getSnapshot } from "../../../src/modes/rpc/get-snapshot.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";

async function openCompactedSession(dir: string): Promise<{
	sessionManager: SessionManager;
	baseCount: number;
	trimmedId: string;
	suffixIds: string[];
}> {
	const writer = SessionManager.create(dir, dir);
	const trimmedId = writer.appendMessage(userMsg("early message before compaction"));
	writer.appendMessage(assistantMsg("early answer"));
	let firstKept = "";
	for (let i = 0; i < 4; i++) {
		const id = writer.appendMessage(userMsg(`turn ${i}`));
		writer.appendMessage(assistantMsg(`reply ${i}`));
		if (i === 3) firstKept = id;
	}
	writer.appendCompaction("compaction summary", firstKept, 400);
	const suffixIds = [
		writer.appendMessage(userMsg("recent prompt 1")),
		writer.appendMessage(assistantMsg("recent reply 1")),
		writer.appendMessage(userMsg("recent prompt 2")),
		writer.appendMessage(assistantMsg("recent reply 2")),
	];
	const file = writer.getSessionFile();
	if (file === undefined) throw new Error("the session has no file");
	const baseCount = writer.getEntryCount();
	writer.dispose();

	const sessionManager = await SessionManager.openAsync(file, dir);
	expect(sessionManager.holdsMaterializedHistory()).toBe(false);
	return { sessionManager, baseCount, trimmedId, suffixIds };
}

function makeRpcSession(sessionManager: SessionManager): AgentSession {
	const admittedIds = new Set<string>();
	const externalAdmission = {
		closed: undefined,
		turnEpoch: 1,
		pendingIds: () => new Set<string>(),
		admittedIds: () => new Set(admittedIds),
		heldPeerDeliveryCount: () => 0,
		has: (id: string) => admittedIds.has(id),
		holdsDelivery: (id: string) => admittedIds.has(id),
		position: () => ({ queue_position: 0 }),
		admit: (record: { readonly delivery_id: string }) => {
			if (admittedIds.has(record.delivery_id)) return { kind: "already_admitted" as const, turn_epoch: 1 };
			admittedIds.add(record.delivery_id);
			return { kind: "started" as const, turn_epoch: 1 };
		},
	};
	return {
		sessionManager,
		externalAdmission,
		agent: { state: { messages: [] }, streamStartTimeoutMs: 0 },
		agentDir: "/tmp",
		model: undefined,
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		isFastModeActive: () => false,
		autoCompactionEnabled: false,
		autoRetryEnabled: false,
		steeringMode: "one-at-a-time",
		followUpMode: "one-at-a-time",
		sessionName: undefined,
		pendingMessageCount: 0,
		extensionRunner: { getFlagValues: () => new Map() },
		settingsManager: SettingsManager.inMemory(),
		lifecycle: { state: "idle" },
		getContextUsage: () => undefined,
		getRetryState: () => undefined,
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
		getAvailableModels: () => [],
		releaseFullHistoryView() {},
	} as unknown as AgentSession;
}

describe("senpi#9978 RPC commands avoid whole-file scans on compacted sessions", () => {
	let dir: string;
	let restoreLoader: (() => void) | undefined;
	let sessionManager: SessionManager | undefined;
	let loads: number;

	beforeEach(() => {
		dir = makeTempDir(join(tmpdir(), "s9978-rpc-"));
		loads = 0;
	});

	afterEach(() => {
		restoreLoader?.();
		restoreLoader = undefined;
		sessionManager?.dispose();
		sessionManager = undefined;
	});

	it("handles concurrent and sequential admitExternalMessage calls with zero whole-file reads", async () => {
		const opened = await openCompactedSession(dir);
		sessionManager = opened.sessionManager;
		restoreLoader = setSessionEntryLoaderForTesting((...args) => {
			loads++;
			return loadEntriesFromFileAsync(...args);
		});

		const session = makeRpcSession(sessionManager);
		const peer = { connectionOrigin: "local" as const, origin: undefined };

		// Burst of 4 concurrent admissions while the file is growing.
		const burst = await Promise.all([
			admitExternalMessage(
				session,
				{
					type: "admit_external_message",
					deliveryId: "del-1",
					text: "hello one",
					deliverAs: "followUp",
				},
				peer,
			),
			admitExternalMessage(
				session,
				{
					type: "admit_external_message",
					deliveryId: "del-2",
					text: "hello two",
					deliverAs: "followUp",
				},
				peer,
			),
			admitExternalMessage(
				session,
				{
					type: "admit_external_message",
					deliveryId: "del-3",
					text: "hello three",
					deliverAs: "followUp",
				},
				peer,
			),
			admitExternalMessage(
				session,
				{
					type: "admit_external_message",
					deliveryId: "del-4",
					text: "hello four",
					deliverAs: "followUp",
				},
				peer,
			),
		]);
		expect(burst.every((r) => r.ok)).toBe(true);

		// Follow-up duplicate and conflict checks stay in-memory (no per-call reducer re-allocation).
		sessionManager.appendCustomEntry("growth", { ok: true });
		const dup = await admitExternalMessage(
			session,
			{
				type: "admit_external_message",
				deliveryId: "del-1",
				text: "hello one",
				deliverAs: "followUp",
			},
			peer,
		);
		const conflict = await admitExternalMessage(
			session,
			{
				type: "admit_external_message",
				deliveryId: "del-1",
				text: "different payload",
				deliverAs: "followUp",
			},
			peer,
		);
		expect(dup.ok && dup.data.kind).toBe("already_admitted");
		expect(conflict.ok && conflict.data.kind).toBe("id_conflict");
		expect(loads).toBe(0);
	});

	it("serves get_entries with verbatim suffix since/before bounds without a whole-file read", async () => {
		const opened = await openCompactedSession(dir);
		sessionManager = opened.sessionManager;
		restoreLoader = setSessionEntryLoaderForTesting((...args) => {
			loads++;
			return loadEntriesFromFileAsync(...args);
		});

		const session = makeRpcSession(sessionManager);
		const [firstSuffix, secondSuffix, thirdSuffix, lastSuffix] = opened.suffixIds;

		const sinceLeaf = await answerGetEntries(session, { type: "get_entries", since: lastSuffix });
		expect(sinceLeaf.success && sinceLeaf.command === "get_entries" && sinceLeaf.data.entries).toEqual([]);
		expect(loads).toBe(0);

		const sinceMid = await answerGetEntries(session, { type: "get_entries", since: firstSuffix });
		expect(
			sinceMid.success && sinceMid.command === "get_entries" && sinceMid.data.entries.map((entry) => entry.id),
		).toEqual([secondSuffix, thirdSuffix, lastSuffix]);
		expect(loads).toBe(0);

		const bounded = await answerGetEntries(session, {
			type: "get_entries",
			since: firstSuffix,
			before: lastSuffix,
		});
		expect(
			bounded.success && bounded.command === "get_entries" && bounded.data.entries.map((entry) => entry.id),
		).toEqual([secondSuffix, thirdSuffix]);
		expect(loads).toBe(0);

		// A trimmed bound is read from its own place in the file.
		const fromTrimmed = await answerGetEntries(session, {
			type: "get_entries",
			since: opened.trimmedId,
			limit: 2,
		});
		expect(fromTrimmed.success && fromTrimmed.command === "get_entries" && fromTrimmed.data.entries).toHaveLength(2);
		expect(loads).toBe(0);
	});

	it("serves getSnapshot tail directly from the verbatim suffix with zero whole-file reads", async () => {
		const opened = await openCompactedSession(dir);
		sessionManager = opened.sessionManager;
		restoreLoader = setSessionEntryLoaderForTesting((...args) => {
			loads++;
			return loadEntriesFromFileAsync(...args);
		});

		const session = makeRpcSession(sessionManager);
		const cursor = { lastAbortSource: undefined, enqueue: () => {} };
		const snapshot = await getSnapshot(session, { tail: 3 }, cursor);
		expect("data" in snapshot && snapshot.data.entries.map((entry) => entry.id)).toEqual(opened.suffixIds.slice(-3));
		expect("data" in snapshot && snapshot.data.history_truncated).toBe(true);
		expect(loads).toBe(0);

		const emptyTail = await getSnapshot(session, { tail: 0 }, cursor);
		expect("data" in emptyTail && emptyTail.data.entries).toEqual([]);
		expect("data" in emptyTail && emptyTail.data.history_truncated).toBe(true);
		expect(loads).toBe(0);
	});
});
