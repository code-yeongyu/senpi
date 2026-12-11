// #8195
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import fsPromises, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
