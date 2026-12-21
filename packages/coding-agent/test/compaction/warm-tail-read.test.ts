import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createWarmAnchorSnapshot } from "../../src/core/compaction/warm-anchor.ts";
import { readWarmCandidateBranch } from "../../src/core/extensions/builtin/compaction/warm-candidate.ts";
import { SessionDisposedError, type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { SessionPageReader } from "../../src/core/session-page-reader.ts";
import { writeEscapedSession } from "../session-manager/3968-fixtures.ts";

function anchorAt(kept: string, entries: SessionEntry[]) {
	const anchor = createWarmAnchorSnapshot(kept, entries);
	if (!anchor) throw new Error("missing test anchor");
	return anchor;
}

describe("warm summary fit reads (senpi#5510)", () => {
	it("loads just the two retained bodies from a paged transcript and respects cancellation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "warm-tail-"));
		const session = SessionManager.open(writeEscapedSession(dir));
		try {
			const entries = await session.getBranch();
			const kept = entries.slice(-2);
			const anchor = anchorAt(kept[0].id, entries);
			const pages = vi.spyOn(SessionPageReader.prototype, "readLines");
			try {
				expect(await session.getBranch(undefined, { warmAnchor: anchor })).toEqual(kept);
				expect(pages.mock.calls.map(([lines]) => lines.map((line) => line.id))).toEqual([
					kept.map((entry) => entry.id),
				]);
				expect(session.holdsMaterializedHistory()).toBe(false);
				const aborted = AbortSignal.abort();
				await expect(session.getBranch(undefined, { warmAnchor: anchor, signal: aborted })).rejects.toMatchObject({
					name: "AbortError",
				});
				const pending = session.getBranch(undefined, { warmAnchor: anchor });
				session.dispose();
				await expect(pending).rejects.toBeInstanceOf(SessionDisposedError);
			} finally {
				pages.mockRestore();
			}
		} finally {
			session.dispose();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses a rewritten prefix, a different checkpoint and a branch move during the read", async () => {
		const session = SessionManager.inMemory();
		const root = session.appendMessage({ role: "user", content: "prefix", timestamp: 1 });
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		const anchor = anchorAt(kept, await session.getBranch());
		const rewritten = { ...anchor, prefixEntryIds: ["sibling"] };
		expect(await session.getBranch(undefined, { warmAnchor: rewritten })).toEqual([]);
		const pending = session.getBranch(undefined, { warmAnchor: anchor });
		session.branch(root);
		await expect(pending).resolves.toEqual([]);
		session.branch(kept);
		session.appendCompaction("new boundary", kept, 200);
		expect(await session.getBranch(undefined, { warmAnchor: anchor })).toEqual([]);
	});

	it("keeps the read snapshot valid when the branch only grows after the anchor", async () => {
		const session = SessionManager.inMemory();
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const entries = await session.getBranch();
		const anchor = anchorAt(kept, entries);
		const read = session.getBranch(undefined, { warmAnchor: anchor });
		session.appendMessage({ role: "user", content: "new", timestamp: 2 });
		expect(await read).toEqual(entries);
		expect(await session.getBranch(undefined, { warmAnchor: anchor })).toEqual(await session.getBranch());
	});

	it("validates a legacy manager's complete branch even when the first kept entry is now the root", async () => {
		const registration = registerFauxProvider();
		const session = SessionManager.inMemory();
		try {
			session.appendMessage({ role: "user", content: "prefix", timestamp: 1 });
			const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
			const entries = await session.getBranch();
			const anchor = anchorAt(kept, entries);
			const model = registration.getModel();
			const legacy = { getBranch: async () => entries };
			expect(await readWarmCandidateBranch(legacy, anchor, model)).toEqual(entries);
			expect(
				await readWarmCandidateBranch({ getBranch: async () => entries.slice(1) }, anchor, model),
			).toBeUndefined();
			expect(await session.getBranch(undefined, { forCompaction: true })).toEqual(entries);
			expect(await session.getBranch(undefined, { warmAnchor: anchor })).toEqual(entries.slice(1));
			expect(await session.getBranch()).toEqual(entries);
		} finally {
			session.dispose();
			registration.unregister();
		}
	});

	it.each(["cursor", "cursor-cli-oauth"])("retains language evidence for %s admission", async (provider) => {
		const registration = registerFauxProvider();
		try {
			const session = SessionManager.inMemory();
			session.appendMessage({ role: "user", content: "한국어로 답해주세요", timestamp: 1 });
			const kept = session.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			const entries = await session.getBranch();
			const model = { ...registration.getModel(), provider };
			expect(await readWarmCandidateBranch(session, anchorAt(kept, entries), model)).toEqual(entries);
		} finally {
			registration.unregister();
		}
	});
});
