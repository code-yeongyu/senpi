import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRootLock } from "../../src/environments/install-lock.ts";

const mocks = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({ ...(await importOriginal<object>()), watch: mocks.watch }));

const limitError = () => Object.assign(new Error("ENOSPC: no file watch left"), { code: "ENOSPC" });

describe("Given an environment root another session is installing into", () => {
	let base: string;

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), "senpi-install-lock-no-watch-"));
	});

	afterEach(() => rm(base, { recursive: true, force: true }));

	/** Runs a second install that reaches its wait while the first one holds the lock. */
	async function waitBehindHolder(): Promise<string> {
		const waiting = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const first = withRootLock(base, () => {
			holding.resolve();
			return release.promise;
		});
		await holding.promise;
		const original = mocks.watch.getMockImplementation();
		mocks.watch.mockImplementation((...args: unknown[]) => {
			waiting.resolve();
			return original?.(...args);
		});
		const second = withRootLock(base, async () => "installed");
		await Promise.race([waiting.promise, second]);
		release.resolve();
		await first;
		return second;
	}

	it("When the system refuses the file watch, then the wait still ends", async () => {
		mocks.watch.mockImplementation(() => {
			throw limitError();
		});
		await expect(waitBehindHolder()).resolves.toBe("installed");
	});

	it("When the file watch fails later, then the wait still ends", async () => {
		mocks.watch.mockImplementation(() => {
			const watcher = Object.assign(new EventEmitter(), { close: () => {} });
			queueMicrotask(() => watcher.emit("error", limitError()));
			return watcher;
		});
		await expect(waitBehindHolder()).resolves.toBe("installed");
	});
});
