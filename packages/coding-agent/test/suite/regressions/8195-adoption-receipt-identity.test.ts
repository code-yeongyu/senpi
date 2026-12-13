// #8195
import { createMemoryStoreMedium, openMemoryStore, openSessionStore } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { replaceFileAtomically } from "../../../src/core/session-file-replace.ts";
import { SessionManager, type SettlementEntryReceipt } from "../../../src/core/session-manager.ts";

type SettlementOutcome =
	| { readonly kind: "resolved"; readonly receipt: SettlementEntryReceipt }
	| { readonly kind: "rejected"; readonly error: unknown };

const hooks: {
	beforeClose: (() => void) | undefined;
} = {
	beforeClose: undefined,
};

beforeAll(() => {
	const openFile = fsPromises.open;
	vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof openFile>) => {
		const handle = await openFile(...args);
		const close = handle.close;
		handle.close = function (this: FileHandle) {
			const run = hooks.beforeClose;
			hooks.beforeClose = undefined;
			run?.();
			return close.call(this);
		};
		return handle;
	});
	syncBuiltinESMExports();
	return () => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	};
});

const roots: string[] = [];

afterEach(() => {
	hooks.beforeClose = undefined;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function freshSession(): { manager: SessionManager; file: string } {
	const root = mkdtempSync(join(tmpdir(), "senpi-8195-receipt-fresh-"));
	roots.push(root);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const file = manager.getSessionFile();
	if (file === undefined) throw new Error("no session file");
	return { manager, file };
}

function adoptingSession(): { adopting: SessionManager; file: string } {
	const root = mkdtempSync(join(tmpdir(), "senpi-8195-receipt-adopt-"));
	roots.push(root);
	const sessionsDir = join(root, "sessions");
	const adopting = SessionManager.create(root, sessionsDir);
	const file = adopting.getSessionFile();
	if (file === undefined) throw new Error("no session file");
	SessionManager.open(file, root, sessionsDir);
	return { adopting, file };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

function idsOnDisk(file: string): string[] {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type?: unknown; id?: unknown })
		.filter((line) => line.type !== "session")
		.map((line) => String(line.id));
}

type VoidOutcome = { readonly kind: "resolved" } | { readonly kind: "rejected"; readonly error: unknown };

function observeSettlement(pending: Promise<SettlementEntryReceipt>): Promise<SettlementOutcome> {
	return pending.then(
		(receipt) => ({ kind: "resolved", receipt }),
		(error: unknown) => ({ kind: "rejected", error }),
	);
}

function observeVoid(pending: Promise<void>): Promise<VoidOutcome> {
	return pending.then(
		() => ({ kind: "resolved" }),
		(error: unknown) => ({ kind: "rejected", error }),
	);
}

describe("settlement receipt identity across close-window reload and replacement (#8195)", () => {
	const modeBitsApply = process.platform !== "win32" && process.getuid?.() !== 0;

	it("rejects a first-batch receipt when lookup by its ID recovers a different row", async () => {
		const { manager, file } = freshSession();
		const original = assistant("original");
		const different = assistant("different");
		hooks.beforeClose = () => {
			const line = readFileSync(file, "utf8").trimEnd().split("\n").at(-1);
			if (!line) throw new Error("missing first-batch row");
			const row = JSON.parse(line);
			expect(row).toMatchObject({ type: "message", message: original });
			writeFileSync(file, `${JSON.stringify({ ...row, message: different })}\n`, { flag: "a" });
		};
		const header = observeVoid(manager.persistHeaderNow());
		const receipt = observeSettlement(manager.appendSettlementMessage(original));
		const commit = observeVoid(manager.transcriptCommitted());
		await header;
		const [settled, committed] = await Promise.all([receipt, commit]);
		const id = manager.getLeafId();
		if (!id) throw new Error("missing submitted entry ID");
		expect(idsOnDisk(file)).toEqual([id, id]);
		const reopened = SessionManager.open(file);
		expect(reopened.getSessionId()).toBe(manager.getSessionId());
		expect(await reopened.getEntry(id)).toMatchObject({ message: different });
		expect(settled).toMatchObject({ kind: "rejected", error: { code: "session_file_replaced" } });
		expect(committed.kind).toBe("rejected");
	});

	it.runIf(modeBitsApply).each(["create", "adopt"])(
		"commits the %s batch when its inode becomes write-only at final close",
		async (flow) => {
			const session = flow === "create" ? freshSession() : adoptingSession();
			const { file } = session;
			const manager = "manager" in session ? session.manager : session.adopting;
			const message = assistant("intact after chmod");
			let before: ReturnType<typeof statSync> | undefined;
			hooks.beforeClose = () => {
				before = statSync(file);
				chmodSync(file, 0o200);
			};
			const header = flow === "create" ? observeVoid(manager.persistHeaderNow()) : undefined;
			const receipt = observeSettlement(manager.appendSettlementMessage(message));
			const commit = observeVoid(manager.transcriptCommitted());
			const [persisted, settled, committed] = await Promise.all([header, receipt, commit]);
			if (!before) throw new Error("writer never closed");
			chmodSync(file, Number(before.mode));
			const id = manager.getLeafId();
			if (!id) throw new Error("missing submitted entry ID");
			expect(statSync(file).ino).toBe(before.ino);
			const reopened = SessionManager.open(file);
			expect(reopened.getSessionId()).toBe(manager.getSessionId());
			expect(await reopened.getEntry(id)).toMatchObject({ message });
			expect(settled).toMatchObject({ kind: "resolved", receipt: { kind: "durable", entryId: id } });
			expect(committed.kind).toBe("resolved");
			if (flow === "create") expect(persisted?.kind).toBe("resolved");
		},
	);

	it("does not commit through a peer after the creator discards its header", async () => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const peer = SessionManager.open(file);
		expect(await manager.discardHeaderOnlyFile()).toBe(true);
		await expect(peer.appendSettlementMessage(assistant("after discard"))).rejects.toBeDefined();
		await expect(peer.transcriptCommitted()).rejects.toThrow();
	});

	it("refuses an intact line when reopening would identify another session", async () => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const message = assistant("unchanged line");
		const receipt = manager.appendSettlementMessage(message);
		const committed = observeVoid(manager.transcriptCommitted());
		const other = freshSession().manager;
		writeFileSync(file, readFileSync(file, "utf8").replace(manager.getSessionId(), other.getSessionId()));
		const reopened = SessionManager.open(file);
		expect(reopened.getSessionId()).toBe(other.getSessionId());
		expect(await reopened.getEntry(reopened.getLeafId() ?? "")).toMatchObject({ message });
		await expect(receipt).rejects.toMatchObject({ code: "session_file_replaced" });
		expect(await committed).toMatchObject({ kind: "rejected", error: { cause: { code: "session_file_replaced" } } });
	});

	it.runIf(modeBitsApply).each(["alias", "write-only"])("commits through an unchanged %s writer", async (mode) => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const path = mode === "alias" ? `${file}.alias` : file;
		if (path !== file) symlinkSync(file, path);
		const peer = SessionManager.open(path);
		const bits = statSync(file).mode;
		const message = assistant("ordinary append");
		try {
			if (mode === "write-only") chmodSync(file, 0o200);
			const receipt = await peer.appendSettlementMessage(message);
			await peer.transcriptCommitted();
			chmodSync(file, bits);
			const reopened = SessionManager.open(path);
			expect(receipt).toMatchObject({ kind: "durable", sessionId: reopened.getSessionId() });
			expect(await reopened.getEntry(receipt.entryId)).toMatchObject({ message });
		} finally {
			chmodSync(file, bits);
		}
	});

	it.each([false, true])("drains across peer growth (settlement in initial batch=%s)", async (initial) => {
		const { manager, file } = freshSession();
		const message = assistant("recover this record");
		let receipt: Promise<SettlementOutcome> | undefined;
		let peerId: string | undefined;
		let local: string | undefined;
		hooks.beforeClose = () => {
			peerId = SessionManager.open(file).appendMessage(assistant("peer append"));
			if (initial) local = manager.appendMessage(assistant("local drain"));
			else receipt = observeSettlement(manager.appendSettlementMessage(message));
		};
		const header = manager.persistHeaderNow();
		if (initial) receipt = observeSettlement(manager.appendSettlementMessage(message));
		await header;
		const outcome = await receipt;
		if (outcome?.kind !== "resolved") throw new Error("missing receipt", { cause: outcome });
		const reopened = SessionManager.open(file);
		const id = outcome.receipt.entryId;
		expect(idsOnDisk(file)).toEqual(initial ? [id, peerId, local] : [peerId, id]);
		expect(await reopened.getEntry(id)).toMatchObject({ message });
		if (initial) expect(reopened.isSettlementEntryOnActiveBranch(id, outcome.receipt.order)).toBe(true);
		await manager.transcriptCommitted();
	});

	it.each([false, true])("waits for both bound storage surfaces (header already complete=%s)", async (complete) => {
		const { manager, file } = freshSession();
		const store = openMemoryStore(createMemoryStoreMedium());
		await store.claim(0, 1);
		await manager.bindDurableStore({ store, epoch: 1 });
		const header = manager.persistHeaderNow();
		if (complete) await header;
		const message = assistant("bound first write");
		const pending = observeSettlement(manager.appendSettlementMessage(message));
		await header;
		const outcome = await pending;
		if (outcome.kind !== "resolved") throw outcome.error;
		const { entryId, sessionId } = outcome.receipt;
		const saved = await openSessionStore(store, 1).load(sessionId);
		expect(saved?.entries.map((row) => JSON.parse(row.line))).toEqual([
			expect.objectContaining({ id: entryId, message }),
		]);
		expect(await SessionManager.open(file).getEntry(entryId)).toMatchObject({ message });
		await manager.transcriptCommitted();
	});

	it.runIf(modeBitsApply).each(["migration", "alternate snapshot"])(
		"rejects an in-place %s during the final close",
		async (rewrite) => {
			const { adopting, file } = adoptingSession();
			const header = readFileSync(file, "utf8");
			if (rewrite === "migration") writeFileSync(file, `${JSON.stringify({ ...JSON.parse(header), version: 1 })}\n`);
			let original: string[] = [];
			let settlement: Promise<SettlementOutcome> | undefined;
			hooks.beforeClose = () => {
				settlement = observeSettlement(adopting.appendSettlementMessage(assistant("during migration")));
				hooks.beforeClose = () => {
					original = idsOnDisk(file);
					const { ino, size } = statSync(file);
					const dir = dirname(file);
					const mode = statSync(dir).mode;
					chmodSync(dir, 0o555);
					try {
						if (rewrite === "migration") {
							expect(SessionManager.open(file).getHeader()?.version).toBe(3);
							expect(statSync(file).size).toBe(size);
						} else {
							const entry = {
								type: "message",
								id: "00000000",
								parentId: null,
								timestamp: new Date(0).toISOString(),
								message: assistant("x".repeat(size)),
							};
							replaceFileAtomically(file, [header, JSON.stringify(entry), "\n"]);
							expect(statSync(file).size).toBeGreaterThan(size);
						}
					} finally {
						chmodSync(dir, mode);
					}
					expect(statSync(file).ino).toBe(ino);
				};
			};
			adopting.appendMessage({ role: "user", content: "prompt", timestamp: 1 });
			const committed = await observeVoid(adopting.transcriptCommitted());
			expect(original).toHaveLength(2);
			expect(idsOnDisk(file)).toHaveLength(rewrite === "migration" ? 2 : 1);
			for (const id of original) expect(idsOnDisk(file)).not.toContain(id);
			expect(await settlement).toMatchObject({ kind: "rejected", error: { code: "session_file_replaced" } });
			expect(committed).toMatchObject({ kind: "rejected", error: { cause: { code: "session_file_replaced" } } });
		},
	);

	it("acknowledges an already-written settlement after reload of the same file", async () => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const pending = manager.appendSettlementMessage(assistant("already written"));
		manager.reloadFromDisk();
		const receipt = await pending;
		expect(receipt.kind).toBe("durable");
		expect(idsOnDisk(file)).toEqual([receipt.entryId]);
	});

	it("finds a synchronous append before a peer's later record", async () => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const peer = SessionManager.open(file);
		const pending = manager.appendSettlementMessage(assistant("first 🐾"));
		const peerId = peer.appendMessage(assistant("second"));
		const receipt = await pending;
		expect(receipt.kind).toBe("durable");
		expect(idsOnDisk(file)).toEqual([receipt.entryId, peerId]);
	});

	it.runIf(modeBitsApply)(
		"retains the adoption cause if setSessionFile fails before replacing the mirror",
		async () => {
			const { adopting, file } = adoptingSession();
			const mode = statSync(file).mode;
			chmodSync(file, 0o444);
			try {
				const id = adopting.appendMessage({ role: "user", content: "prompt", timestamp: 1 });
				await expect(adopting.transcriptCommitted()).rejects.toMatchObject({ cause: { code: "EACCES" } });
				chmodSync(file, 0);
				expect(() => adopting.setSessionFile(file)).toThrow(expect.objectContaining({ code: "EACCES" }));
				expect(adopting.getLeafId()).toBe(id);
			} finally {
				chmodSync(file, mode);
			}
			await expect(adopting.transcriptCommitted()).rejects.toMatchObject({ cause: { code: "EACCES" } });
		},
	);

	it("acknowledges a settlement when a peer only appends after it in the final close", async () => {
		const { adopting, file } = adoptingSession();
		const peer = SessionManager.open(file);
		let settlement: Promise<SettlementEntryReceipt> | undefined;
		let peerId: string | undefined;
		hooks.beforeClose = () => {
			settlement = adopting.appendSettlementMessage(assistant("before peer"));
			hooks.beforeClose = () => {
				peerId = peer.appendMessage(assistant("after settlement"));
			};
		};
		const userId = adopting.appendMessage({ role: "user", content: "prompt", timestamp: 1 });
		await adopting.transcriptCommitted();
		const receipt = await settlement;
		expect(receipt?.kind).toBe("durable");
		expect(idsOnDisk(file)).toEqual([userId, receipt?.entryId, peerId]);
	});

	it.each([false, true])("rejects changed bytes under an unchanged settlement ID (reload=%s)", async (reload) => {
		const { manager, file } = freshSession();
		await manager.persistHeaderNow();
		const pending = manager.appendSettlementMessage(assistant("old answer"));
		const original = readFileSync(file, "utf8");
		writeFileSync(file, original.replace("old answer", "new answer"));
		if (reload) manager.reloadFromDisk();
		await expect(pending).rejects.toMatchObject({ code: "session_file_replaced" });
		if (!reload) {
			await expect(manager.transcriptCommitted()).rejects.toMatchObject({
				cause: { code: "session_file_replaced" },
			});
			manager.reloadFromDisk();
		}
		const next = await manager.appendSettlementMessage(assistant("valid after reload"));
		expect(idsOnDisk(file).at(-1)).toBe(next.entryId);
	});

	it("rejects a close-window settlement after reloadFromDisk swaps the mirror without poisoning the reloaded mirror", async () => {
		const { adopting, file } = adoptingSession();
		const inoBefore = statSync(file).ino;
		const candidate = assistant("buffered before reloadFromDisk");
		let settlementOutcome: Promise<SettlementOutcome> | undefined;
		hooks.beforeClose = () => {
			settlementOutcome = observeSettlement(adopting.appendSettlementMessage(candidate));
			adopting.reloadFromDisk();
		};

		const userId = adopting.appendMessage({ role: "user", content: "prompt", timestamp: 1 });
		await adopting.transcriptCommitted();
		expect(settlementOutcome).toBeDefined();
		const outcome = await settlementOutcome;

		expect(statSync(file).ino).toBe(inoBefore);
		expect(idsOnDisk(file)).toEqual([userId]);
		expect(outcome).toMatchObject({
			kind: "rejected",
			error: { code: "session_settlement_authority_changed" },
		});

		expect(adopting.isTranscriptFlushed()).toBe(true);
		await expect(adopting.transcriptCommitted()).resolves.toBeUndefined();
		await expect(adopting.persistHeaderNow()).resolves.toBeUndefined();

		const afterReload = assistant("settled on reloaded valid mirror");
		const freshReceipt = await adopting.appendSettlementMessage(afterReload);
		expect(freshReceipt).toMatchObject({
			kind: "durable",
			parentId: userId,
			message: afterReload,
		});
		expect(idsOnDisk(file)).toEqual([userId, freshReceipt.entryId]);
	});

	it("rejects a close-window adoption settlement when the active path is atomically replaced before the final close completes", async () => {
		const { adopting, file } = adoptingSession();
		const savedHeader = readFileSync(file, "utf8");
		const inoBefore = statSync(file).ino;
		const candidate = assistant("appended to original inode before replacement");
		let idsBeforeReplacement: string[] | undefined;
		let settlementOutcome: Promise<SettlementOutcome> | undefined;
		hooks.beforeClose = () => {
			settlementOutcome = observeSettlement(adopting.appendSettlementMessage(candidate));
			hooks.beforeClose = () => {
				idsBeforeReplacement = idsOnDisk(file);
				const replacement = join(dirname(file), "replacement.jsonl");
				writeFileSync(replacement, savedHeader);
				renameSync(replacement, file);
			};
		};

		const userId = adopting.appendMessage({ role: "user", content: "prompt", timestamp: 1 });
		const commitOutcome = await observeVoid(adopting.transcriptCommitted());
		expect(settlementOutcome).toBeDefined();
		const outcome = await settlementOutcome;

		expect(idsBeforeReplacement).toHaveLength(2);
		expect(idsBeforeReplacement?.[0]).toBe(userId);
		expect(statSync(file).ino).not.toBe(inoBefore);
		expect(idsOnDisk(file)).toEqual([]);
		expect(outcome).toMatchObject({
			kind: "rejected",
			error: { code: "session_file_replaced" },
		});
		expect(commitOutcome).toMatchObject({
			kind: "rejected",
			error: { cause: { code: "session_file_replaced" } },
		});
		expect(adopting.isTranscriptFlushed()).toBe(false);
		await expect(adopting.appendSettlementMessage(assistant("after replacement refusal"))).rejects.toMatchObject({
			code: "session_file_replaced",
		});
		await expect(adopting.persistHeaderNow()).rejects.toMatchObject({
			code: "session_file_replaced",
		});
		expect(readFileSync(file, "utf8")).toBe(savedHeader);
	});

	it("rejects a persistHeaderNow settlement when the active path is atomically replaced before close completes without deleting the replacement", async () => {
		const { manager, file } = freshSession();
		const candidate = assistant("written during persistHeaderNow before replacement");
		let inoBefore: number | undefined;
		let idsBeforeReplacement: string[] | undefined;
		let savedHeader = "";
		hooks.beforeClose = () => {
			inoBefore = statSync(file).ino;
			idsBeforeReplacement = idsOnDisk(file);
			savedHeader = `${readFileSync(file, "utf8").split("\n")[0]}\n`;
			const replacement = join(dirname(file), "replacement-header.jsonl");
			writeFileSync(replacement, savedHeader);
			renameSync(replacement, file);
		};

		const firstWrite = observeVoid(manager.persistHeaderNow());
		const settlementOutcome = observeSettlement(manager.appendSettlementMessage(candidate));

		const outcome = await settlementOutcome;
		const writeOutcome = await firstWrite;
		expect(idsBeforeReplacement).toHaveLength(1);
		expect(statSync(file).ino).not.toBe(inoBefore);
		expect(idsOnDisk(file)).toEqual([]);
		expect(outcome).toMatchObject({
			kind: "rejected",
			error: { code: "session_file_replaced" },
		});
		expect(writeOutcome).toMatchObject({
			kind: "rejected",
			error: { code: "session_file_replaced" },
		});
		expect(manager.isTranscriptFlushed()).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(savedHeader);
		await expect(
			manager.appendSettlementMessage(assistant("after header replacement refusal")),
		).rejects.toMatchObject({
			code: "session_file_replaced",
		});
		await expect(manager.persistHeaderNow()).rejects.toMatchObject({
			code: "session_file_replaced",
		});
	});
});
