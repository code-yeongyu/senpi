import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { writtenDeliveryIds } from "../../src/core/delivery-ids.ts";
import {
	loadEntriesFromFileAsync,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../../src/core/session-manager.ts";
import { admitExternalMessage } from "../../src/modes/rpc/admit-external-message-command.ts";
import type { RpcAdmitExternalMessageCommand } from "../../src/modes/rpc/admit-external-message-wire.ts";
import { deliveryUnder } from "../../src/modes/rpc/admission-id-book.ts";
import { ClientAdmissions } from "../../src/modes/rpc/client-admissions.ts";
import { createHarness } from "../suite/harness.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

async function compacted() {
	const dir = makeTempDir(join(tmpdir(), "replaced-history-"));
	const writer = SessionManager.create(dir, dir);
	const root = writer.appendMessage(userMsg("original root"));
	const reply = writer.appendMessage(assistantMsg("original reply"));
	const kept = writer.appendMessage(userMsg("kept"));
	const answer = writer.appendMessage(assistantMsg("kept reply"));
	const summary = writer.appendCompaction("first summary", kept, 500);
	const file = writer.getSessionFile();
	writer.dispose();
	if (file === undefined) throw new Error("expected persisted history");
	const manager = await SessionManager.openAsync(file, dir);
	expect(manager.holdsMaterializedHistory()).toBe(false);
	return { manager, file, dir, root, kept, ids: [root, reply, kept, answer, summary] };
}

// Hold the completed parse, not a clock: the first reader cannot have seen the next write.
function holdFirstLoad() {
	const reachedEnd = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let reads = 0;
	let running = 0;
	let peak = 0;
	const restore = setSessionEntryLoaderForTesting(async (...args) => {
		const number = ++reads;
		peak = Math.max(peak, ++running);
		try {
			const entries = await loadEntriesFromFileAsync(...args);
			if (number === 1) {
				reachedEnd.resolve();
				await resume.promise;
			}
			return entries;
		} finally {
			running--;
		}
	});
	return { end: reachedEnd.promise, release: resume.resolve, restore, counts: () => ({ reads, peak }) };
}

it.each(["reload", "same file", "fork", "compaction then reload"])(
	"a joined reader gets the history of its call across %s",
	async (operation) => {
		const { manager, file, root, kept, ids } = await compacted();
		const load = holdFirstLoad();
		try {
			const first = manager.getEntries();
			await load.end;
			const written =
				operation === "compaction then reload"
					? manager.appendCompaction("new summary", kept, 700)
					: manager.appendCustomEntry("joined", { text: "before join" });
			const second = manager.getEntries();
			const folded = manager.reduceHistory<string[]>({
				initial: () => [],
				add: (seen, entry) => [...seen, entry.id],
			});
			manager.appendCustomEntry("too late", {});
			if (operation === "fork") {
				// Bring the root back into the mirror so the fork need not wait on the held loader.
				manager.branch(root);
				const fork = await manager.createBranchedSession(root);
				expect(fork).not.toBe(file);
				manager.appendCustomEntry("fork only", {});
			} else if (operation === "same file") manager.setSessionFile(file);
			else manager.reloadFromDisk();
			expect(load.counts()).toEqual({ reads: 1, peak: 1 });
			load.release();
			const [before, joined, reduced] = await Promise.all([first, second, folded]);
			expect(before.map((entry) => entry.id)).toEqual(ids);
			expect({ joined: joined.map((entry) => entry.id), reduced }).toEqual({
				joined: [...ids, written],
				reduced: [...ids, written],
			});
			expect(load.counts()).toEqual({ reads: 2, peak: 1 });
		} finally {
			load.release();
			load.restore();
			manager.dispose();
		}
	},
);

it("a notice retried after reload is already admitted by the transcript alone", async () => {
	const { manager, file, dir } = await compacted();
	const live = await createHarness({ sessionManager: manager });
	const command: RpcAdmitExternalMessageCommand = {
		type: "admit_external_message",
		deliveryId: "once",
		text: "delivery",
		deliverAs: "notice",
	};
	const send = (session: typeof live.session) =>
		admitExternalMessage(session, command, { origin: undefined, connectionOrigin: "local" });
	const load = holdFirstLoad();
	try {
		manager.dropMaterializedCaches();
		const first = manager.getEntries();
		await load.end;
		expect(await send(live.session)).toMatchObject({ ok: true, data: { kind: "queued" } });
		const second = manager.getEntries();
		manager.reloadFromDisk();
		load.release();
		expect(load.counts()).toEqual({ reads: 1, peak: 1 });
		await Promise.all([first, second]);
		const reopened = await SessionManager.openAsync(file, dir);
		const fresh = await createHarness({ sessionManager: reopened });
		try {
			expect(ClientAdmissions.admittedUnder(fresh.session, command.deliveryId)).toBeUndefined();
			expect(deliveryUnder(fresh.session, command.deliveryId, new Map())).toBeUndefined();
			const count = reopened.getEntryCount();
			expect(await send(fresh.session)).toMatchObject({ ok: true, data: { kind: "already_admitted" } });
			expect(reopened.getEntryCount()).toBe(count);
			expect(await reopened.reduceHistory(writtenDeliveryIds)).toContain("rpc:local/once");
		} finally {
			fresh.cleanup();
		}
	} finally {
		load.release();
		load.restore();
		live.cleanup();
	}
});
