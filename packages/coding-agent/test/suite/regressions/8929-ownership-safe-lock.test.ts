import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireOwnershipSafeLock, isBusy } from "../../../src/modes/rpc/ownership-safe-lock.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "sqlite-contention-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

// senpi#8929: inspect the actual SQLite busy handler at a real collision. Wall times
// cannot distinguish a sleeping thread from an overloaded test runner.
it("yields on a busy database so the same event loop can release the holder", async () => {
	const path = join(root, "shared.lock");
	const release = await acquireOwnershipSafeLock(path);
	const firstBusy = Promise.withResolvers<unknown>();
	const exec = DatabaseSync.prototype.exec;
	vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
		try {
			return exec.call(this, sql);
		} catch (error) {
			if (isBusy(error)) firstBusy.resolve(this.prepare("PRAGMA busy_timeout").get()?.timeout);
			throw error;
		}
	});

	const waiting = acquireOwnershipSafeLock(path);
	let timeout: unknown;
	try {
		timeout = await Promise.race([firstBusy.promise, waiting]);
		if (typeof timeout === "function") {
			await timeout();
			throw new Error("overlapping lock owners");
		}
		const other = await acquireOwnershipSafeLock(join(root, "separate.lock"));
		await other();
	} finally {
		await release();
	}
	const unlock = await waiting;
	await unlock();
	expect(timeout).toBe(0);
});

it("refuses a zero-retry contender without disturbing the original owner's transaction", async () => {
	const path = join(root, "once.lock");
	const immediate = { retries: { retries: 0, minTimeout: 0, maxTimeout: 1 } };
	const release = await acquireOwnershipSafeLock(path);
	try {
		await expect(acquireOwnershipSafeLock(path, immediate)).rejects.toSatisfy(isBusy);
		await expect(acquireOwnershipSafeLock(path, immediate)).rejects.toSatisfy(isBusy);
	} finally {
		await release();
	}
	const next = await acquireOwnershipSafeLock(path, immediate);
	await next();
});

it("expires a contended attempt without committing or releasing the other connection", async () => {
	const path = join(root, "expiry.lock");
	const release = await acquireOwnershipSafeLock(path);
	try {
		await expect(
			acquireOwnershipSafeLock(path, { retries: { retries: 1, minTimeout: 20, maxTimeout: 5 } }),
		).rejects.toSatisfy(isBusy);
		await expect(
			acquireOwnershipSafeLock(path, { retries: { retries: 0, minTimeout: 0, maxTimeout: 1 } }),
		).rejects.toSatisfy(isBusy);
	} finally {
		await release();
	}
	const next = await acquireOwnershipSafeLock(path);
	await next();
});
