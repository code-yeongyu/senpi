import { mkdtempSync } from "node:fs";
import { readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { admitRetirement, readSessionRetirement, recordRetirement } from "../../../src/core/session-retirement.ts";

const id = "restoring";
const target = { durableSessionId: id };
const unavailable = {
	code: "retirement_store_unavailable",
	detail: { store: "retired-sessions", action: "check_retirement_store_and_retry" },
};

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "host-admission-"));
	dirs.push(dir);
	const local = {
		pending: new Map<string, Set<() => void>>(),
		graceMs: 10_000,
		busy: () => new Error("still opening"),
	};
	async function open(durableSessionId = id, explicit = false) {
		const held = await admitRetirement(dir, { durableSessionId }, explicit, local);
		if (!held) throw new Error("expected a durable admission");
		return held;
	}
	return { dir, local, open };
}

describe("host-local RPC retirement admission (senpi#9003)", () => {
	it("hands off one identity in order while another identity opens independently", async () => {
		const { dir, local, open } = fixture();
		const first = await open();
		const order: number[] = [];
		const attach = async (index: number) => {
			const next = await open();
			try {
				order.push(index);
				await next.check(id);
				await first.release();
				await next.consume();
			} finally {
				await next.release();
			}
		};
		const attaching = Promise.all([attach(2), attach(3)]);
		const other = await open("independent");
		await other.release();
		await first.check(id);
		await first.release();
		await attaching;
		expect(order).toEqual([2, 3]);
		expect(local.pending.size).toBe(0);
		expect(await readdir(join(dir, "retired-sessions"))).toEqual([]);
	});

	it("removes an abandoned attach while the current opener is still active", async () => {
		const { dir, local, open } = fixture();
		const first = await open();
		const stop = new AbortController();
		const attaching = admitRetirement(dir, target, false, { ...local, signal: stop.signal });
		const reason = new Error("client left");
		stop.abort(reason);
		try {
			await expect(attaching).rejects.toBe(reason);
			expect(local.pending.get(id)?.size).toBe(0);
			await first.check(id);
		} finally {
			await first.release();
		}
		const next = await open();
		await next.check(id);
		await next.release();
		expect(local.pending.size).toBe(0);
	});

	it("hands off to a later caller when the middle request leaves", async () => {
		const { dir, local, open } = fixture();
		const first = await open();
		const stop = new AbortController();
		const middle = admitRetirement(dir, target, false, { ...local, signal: stop.signal });
		const last = open();
		const outcome = Promise.allSettled([middle, last]);
		const reason = new Error("disconnect");
		stop.abort(reason);
		await first.release();
		const [cancelled, next] = await outcome;
		if (cancelled.status === "fulfilled") await cancelled.value?.release();
		if (next.status === "rejected") throw next.reason;
		await next.value.check(id);
		await next.value.release();
		expect(cancelled).toEqual({ status: "rejected", reason });
		expect(local.pending.size).toBe(0);
	});

	it("never queues an already abandoned request, even for an idle identity", async () => {
		const { dir, local } = fixture();
		const reason = new Error("cancelled");
		await expect(admitRetirement(dir, target, false, { ...local, signal: AbortSignal.abort(reason) })).rejects.toBe(
			reason,
		);
		expect(local.pending.size).toBe(0);
		expect(await readdir(dir)).toEqual([]);
	});

	it("bounds the wait without stealing the original admission", async () => {
		const { dir, local, open } = fixture();
		const first = await open();
		try {
			// The store is healthy, so the refusal is the caller's own: another open is running (senpi#10023).
			await expect(admitRetirement(dir, target, false, { ...local, graceMs: 0 })).rejects.toThrow("still opening");
			await first.check(id);
			expect(local.pending.get(id)?.size).toBe(0);
		} finally {
			await first.release();
		}
		expect(local.pending.size).toBe(0);
	});

	it("does not exhaust the disk lock budget on a slow restore", async () => {
		const { local, open } = fixture();
		const first = await open();
		const waiting = open();
		const released = new Promise<void>((resolve, reject) => {
			setTimeout(() => void first.release().then(resolve, reject), 1_850);
		});
		try {
			const attached = await waiting;
			await attached.check(id);
			await attached.release();
		} finally {
			await released;
		}
		expect(local.pending.size).toBe(0);
	});

	it("checks the restored marker after rollback and clears the queue after refusal", async () => {
		const { dir, local, open } = fixture();
		const marker = await recordRetirement(dir, id, "requested");
		const reopening = await open(id, true);
		await reopening.consume();
		const refused = open();
		await reopening.rollback();
		await expect(refused).rejects.toMatchObject({ code: "session_retired", detail: marker });
		expect(await readSessionRetirement(dir, id)).toEqual(marker);
		expect(local.pending.size).toBe(0);
		const accepted = await open(id, true);
		await accepted.consume();
		await accepted.release();
		await (await open()).release();
		expect(local.pending.size).toBe(0);
	});

	it("restores the marker of a reopen that fails after it gave the identity on, unless others hold the session", async () => {
		const { dir, local, open } = fixture();
		for (const sessionSurvives of [true, false]) {
			const marker = await recordRetirement(dir, id, "requested");
			const reopening = await open(id, true);
			await reopening.consume();
			await reopening.release();
			await reopening.rollback(sessionSurvives);
			expect(await readSessionRetirement(dir, id)).toEqual(sessionSurvives ? undefined : marker);
		}
		expect(local.pending.size).toBe(0);
	});

	it("releases a failed store acquisition and never reserves a fresh session", async () => {
		const { dir, local, open } = fixture();
		const store = join(dir, "retired-sessions");
		await writeFile(store, "unavailable");
		await expect(open()).rejects.toMatchObject(unavailable);
		expect(local.pending.size).toBe(0);
		await unlink(store);
		expect(await admitRetirement(dir, {}, false, local)).toBeUndefined();
		expect(local.pending.size).toBe(0);
		await (await open()).release();
		expect(local.pending.size).toBe(0);
	});
});
