import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionPageReader } from "../../src/core/session-page-reader.ts";
import {
	SessionManager,
	type SessionContext,
	type SessionEntry,
	type SessionProjection,
} from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function comparable(value: unknown): string {
	return JSON.stringify(value, (key, item) => (key === "__piSessionContextEntryId" ? undefined : item));
}

function toolAssistant(toolCallId: string, text: string, runtimeItemKey?: string) {
	return {
		...assistantMsg(text),
		content: [
			{ type: "text" as const, text },
			{
				type: "toolCall" as const,
				id: toolCallId,
				name: "read",
				arguments: { path: "README.md" },
				...(runtimeItemKey === undefined ? {} : { runtimeItemKey }),
			},
		],
		stopReason: "toolUse" as const,
	};
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

type Snapshot = {
	readonly branch: readonly SessionEntry[];
	readonly context: SessionContext;
	readonly projection: SessionProjection;
};

async function cachedSnapshot(session: SessionManager): Promise<Snapshot> {
	return {
		branch: await session.getBranch(),
		context: await session.buildSessionContext(),
		projection: await session.buildSessionProjection(),
	};
}

async function readSnapshot(session: SessionManager): Promise<Snapshot> {
	session.dropMaterializedCaches();
	return cachedSnapshot(session);
}

function expectSame(cached: Snapshot, read: Snapshot): void {
	expect(comparable(cached.branch)).toBe(comparable(read.branch));
	expect(comparable(cached.context)).toBe(comparable(read.context));
	expect(comparable(cached.projection)).toBe(comparable(read.projection));
}

describe("an opened session answers its first branch and context reads from the load (no second pass)", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "loaded-branch-")));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads no entry line for getBranch, buildSessionContext and buildSessionProjection after an open", async () => {
		const writer = SessionManager.create(dir, dir);
		writer.appendMessage(userMsg("first"));
		writer.appendMessage(assistantMsg("answer"));
		writer.appendMessage(userMsg("second"));
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		writer.dispose();

		const session = await SessionManager.openAsync(file, dir, dir);
		try {
			const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
			const branch = await session.getBranch();
			const context = await session.buildSessionContext();
			const projection = await session.buildSessionProjection();

			expect(reads).not.toHaveBeenCalled();
			expect(branch.map((entry) => entry.id)).toHaveLength(3);
			expect(comparable(context)).toContain("second");
			expect(comparable(projection)).toContain("second");

			session.appendMessage(userMsg("third"));
			const after = await session.getBranch();
			expect(reads).not.toHaveBeenCalled();
			expect(after.map((entry) => entry.type)).toEqual(["message", "message", "message", "message"]);
			expect(comparable(after)).toContain("third");

			session.branch(branch[0]?.id ?? "");
			const moved = await session.getBranch();
			expect(reads).toHaveBeenCalled();
			expect(moved.map((entry) => entry.id)).toEqual([branch[0]?.id]);
		} finally {
			session.dispose();
		}
	});

	it("gives the same relinked branch as a read on a trimmed mirror", async () => {
		const writer = SessionManager.create(dir, dir);
		const first = writer.appendMessage(userMsg("first"));
		writer.appendMessage(assistantMsg("answer one"));
		const kept = writer.appendMessage(userMsg("kept"));
		writer.appendMessage(assistantMsg("answer two"));
		writer.appendCompaction("summary", kept, 100);
		writer.appendMessage(userMsg("after compaction"));
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		const total = writer.getEntryCount();
		writer.dispose();

		for (const session of [SessionManager.open(file, dir, dir), await SessionManager.openAsync(file, dir, dir)]) {
			try {
				const cached = await cachedSnapshot(session);
				expect(cached.branch.length).toBeLessThan(total);
				expect(cached.branch.some((entry) => entry.id === first)).toBe(false);
				const read = await readSnapshot(session);
				expectSame(cached, read);
				expect(cached.branch.map((entry) => entry.parentId)).toEqual(read.branch.map((entry) => entry.parentId));
			} finally {
				session.dispose();
			}
		}
	});

	it("gives the same branch, context and projection as a read after the cache is dropped, over seeded random histories", async () => {
		const random = seeded(0x10ad);
		const pick = <T>(items: readonly T[]): T => {
			const item = items[Math.floor(random() * items.length)];
			if (item === undefined) throw new Error("expected an item");
			return item;
		};
		let trimmed = 0;
		for (let history = 0; history < 8; history++) {
			const historyDir = realpathSync(mkdtempSync(join(dir, "history-")));
			const writer = SessionManager.create(historyDir, historyDir);
			let call = 0;
			for (let step = 0; step < 16; step++) {
				const roll = random();
				if (roll < 0.22) writer.appendMessage(userMsg("question " + step));
				else if (roll < 0.42) writer.appendMessage(toolAssistant("call-" + step, "calling " + step, "key-" + step));
				else if (roll < 0.56)
					writer.appendMessage({
						role: "toolResult",
						toolCallId: "call-" + step,
						toolName: "read",
						content: [{ type: "text", text: "result " + step }],
						isError: false,
						timestamp: 1700000000000 + step,
					} as never);
				else if (roll < 0.64) writer.appendCustomEntry("note", { step });
				else if (roll < 0.72) writer.appendCustomMessageEntry("note", "custom message " + step, false, { step });
				else if (roll < 0.8) {
					const target = writer
						.getBranchStructure()
						.find((entry) => entry.type === "message" && entry.message.role === "user");
					if (target) writer.appendContextEdit(target.id, step % 2 === 0 ? null : { content: "edited " + step });
				} else if (roll < 0.88) {
					const entries = writer.getBranchStructure().filter((entry) => entry.type === "message");
					const early = entries[Math.min(1, entries.length - 1)];
					if (early) writer.branch(early.id);
				} else if (roll < 0.94) {
					const kept = writer.getBranchStructure().find((entry) => entry.type === "message");
					if (kept) writer.appendCompaction("summary " + step, kept.id, 50 + step, { kept: step }, false);
				} else {
					const leaf = writer.getLeafId();
					if (leaf !== null) {
						const path = writer.getBranchStructure();
						const from = pick(path);
						writer.appendEntry({
							type: "custom",
							id: "imported-" + call++,
							parentId: leaf,
							timestamp: new Date(1700000000000 + step).toISOString(),
							customType: "imported",
							data: { step },
						});
						void from;
					}
				}
			}
			const file = writer.getSessionFile();
			if (file === undefined) throw new Error("expected a session file");
			writer.dispose();

			for (const mode of ["open", "openAsync"] as const) {
				const session =
					mode === "open"
						? SessionManager.open(file, historyDir, historyDir)
						: await SessionManager.openAsync(file, historyDir, historyDir);
				try {
					const cached = await cachedSnapshot(session);
					if (cached.branch.length < session.getEntryCount()) trimmed += 1;
					const read = await readSnapshot(session);
					expectSame(cached, read);
					// with the cache dropped, the read path still answers with forCompaction
					const compaction = await session.getBranch(undefined, { forCompaction: true });
					expect(compaction.map((entry) => entry.id)).toEqual(read.branch.map((entry) => entry.id));
				} finally {
					session.dispose();
				}
			}
		}
		expect(trimmed).toBeGreaterThan(0);
	});
});
