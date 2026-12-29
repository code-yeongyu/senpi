import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withRootLock } from "../../src/environments/install-lock.ts";

const limitError = () => Object.assign(new Error("ENOSPC: no file watch left"), { code: "ENOSPC" });

describe("Given an environment root another session is installing into", () => {
	let base: string;

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), "senpi-install-lock-no-watch-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		await rm(base, { recursive: true, force: true });
	});

	/** Runs a second install that reaches its wait, where `watch` answers, while the first one holds the lock. */
	async function waitBehindHolder(watch: () => fs.FSWatcher): Promise<string> {
		const waiting = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const first = withRootLock(base, () => {
			holding.resolve();
			return release.promise;
		});
		await holding.promise;
		vi.spyOn(fs, "watch").mockImplementation(() => {
			waiting.resolve();
			return watch();
		});
		syncBuiltinESMExports();
		const second = withRootLock(base, async () => "installed");
		await Promise.race([waiting.promise, second]);
		release.resolve();
		await first;
		return second;
	}

	it("When the system refuses the file watch, then the wait still ends", async () => {
		const refuse = () => {
			throw limitError();
		};
		await expect(waitBehindHolder(refuse)).resolves.toBe("installed");
	});

	it("When the file watch fails later, then the wait still ends", async () => {
		const failLater = () => {
			const watcher = Object.assign(new EventEmitter(), { close: () => {} });
			queueMicrotask(() => watcher.emit("error", limitError()));
			return watcher as unknown as fs.FSWatcher;
		};
		await expect(waitBehindHolder(failLater)).resolves.toBe("installed");
	});
});
