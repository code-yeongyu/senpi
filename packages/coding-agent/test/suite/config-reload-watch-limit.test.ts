import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import workerThreads, { type Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import configReloadExtension from "../../src/core/extensions/builtin/config-reload/index.ts";
import {
	ConfigReloadWatchEngine,
	createFsWatchEventSource,
} from "../../src/core/extensions/builtin/config-reload/watch-engine.ts";
import type { ExtensionAPI, ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { createHarness } from "./harness.ts";

const refused = { watches: 0, timers: new Set<NodeJS.Timeout>() };

/** Runs the watch worker's own source on the real file system, where every fs.watch is refused as it is at the limit. */
function workerAtTheLimit(source: string) {
	const worker = Object.assign(new EventEmitter(), {
		postMessage: (message: unknown) => queueMicrotask(() => port.emit("message", message)),
		terminate: async () => 0,
	});
	const port = Object.assign(new EventEmitter(), {
		postMessage: (message: unknown) => queueMicrotask(() => worker.emit("message", message)),
	});
	const watch = () => {
		refused.watches++;
		throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" });
	};
	runInNewContext(source, {
		Atomics,
		setInterval: (callback: () => void, ms: number) => {
			const timer = setInterval(callback, ms);
			refused.timers.add(timer);
			return timer;
		},
		clearInterval: (timer: NodeJS.Timeout) => {
			refused.timers.delete(timer);
			clearInterval(timer);
		},
		require: (name: string) => (name === "node:fs" ? { ...fs, watch } : { parentPort: port }),
	});
	return worker;
}

describe.skipIf(process.platform === "win32")("config reload when the system has no file watch left", () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(join(tmpdir(), "config-reload-limit-"));
		const RealWorker = workerThreads.Worker;
		vi.spyOn(workerThreads, "Worker").mockImplementation(function startWorker(source, options) {
			const watches = typeof source === "string" && source.includes("Recursive watch worker");
			return watches ? (workerAtTheLimit(source) as unknown as Worker) : new RealWorker(source, options);
		});
		syncBuiltinESMExports();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("still reports an edit, a new folder and a removed file, with one timer that ends with the watch", async () => {
		for (const name of ["one", "two"]) {
			fs.mkdirSync(join(root, name));
			fs.writeFileSync(join(root, name, "SKILL.md"), "first");
		}
		const changed = new Set<string>();
		let arrived = () => {};
		const reports = (path: string) =>
			new Promise<void>((resolve) => {
				changed.clear();
				arrived = () => changed.has(path) && resolve();
			});
		const errors: unknown[] = [];
		let watching = () => {};
		const started = new Promise<void>((resolve) => {
			watching = resolve;
		});
		const engine = new ConfigReloadWatchEngine({
			targets: [{ id: "skills", kind: "dir-recursive", path: root }],
			subscribe: createFsWatchEventSource(
				(error) => {
					if (errors.push(error) === 3) watching();
				},
				{ platform: "linux" },
			),
			debounceMs: 20,
			onRealChange: ({ changedPaths }) => {
				for (const path of changedPaths) changed.add(path);
				arrived();
			},
		});
		await started;

		const edited = reports(join(root, "two", "SKILL.md"));
		fs.writeFileSync(join(root, "two", "SKILL.md"), "second");
		await edited;
		const created = reports(join(root, "three", "SKILL.md"));
		fs.mkdirSync(join(root, "three"));
		fs.writeFileSync(join(root, "three", "SKILL.md"), "first");
		await created;
		const removed = reports(join(root, "one", "SKILL.md"));
		fs.rmSync(join(root, "one", "SKILL.md"));
		await removed;

		expect(errors[0]).toMatchObject({ code: "ENOSPC" });
		expect(refused.timers.size).toBe(1);
		await engine.close();
		expect(refused.timers.size).toBe(0);
	});

	it("reports an edit of the file a linked config file points to beside it", async () => {
		fs.writeFileSync(join(root, "models.real.json"), "first");
		fs.symlinkSync("models.real.json", join(root, "models.json"));
		const reported = Promise.withResolvers<readonly string[]>();
		const engine = new ConfigReloadWatchEngine({
			targets: [{ id: "json", kind: "dir", path: root, allowList: ["models.json"], followConfigFileLinks: true }],
			subscribe: createFsWatchEventSource(
				() => fs.writeFileSync(join(root, "models.real.json"), "the second content"),
				{ platform: "linux" },
			),
			debounceMs: 20,
			onRealChange: ({ changedPaths }) => reported.resolve(changedPaths),
		});
		expect(await reported.promise).toEqual([join(root, "models.json")]);
		await engine.close();
	});

	it("leaves the check to a subscriber that did not ask for it", async () => {
		const refusedWatch = Promise.withResolvers<unknown>();
		const subscribe = createFsWatchEventSource((error) => refusedWatch.resolve(error), { platform: "linux" });
		const unsubscribe = subscribe(root, () => {}, { recursive: false });
		expect(await refusedWatch.promise).toMatchObject({ code: "ENOSPC" });
		expect(refused.timers.size).toBe(0);
		await unsubscribe();
	});

	it("tells the person once in a session, whichever instance of the extension finds out", async () => {
		fs.mkdirSync(join(root, "extensions"));
		const notices: string[] = [];
		refused.watches = 0;
		// A reload replaces the extension within one session, so two instances stand for before and after it.
		const extension = (pi: ExtensionAPI) => configReloadExtension(pi, { agentDir: root });
		const harness = await createHarness({ extensionFactories: [extension, extension] });
		try {
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: { notify: (message: string) => notices.push(message) } as unknown as ExtensionUIContext,
			});
			// The worker stand-in answers in microtasks, so every refusal has arrived by the next turn.
			await new Promise((resolve) => setImmediate(resolve));
			expect(refused.watches).toBeGreaterThan(1);
			expect(notices.filter((notice) => notice.includes("no file watch left"))).toHaveLength(1);
		} finally {
			await harness.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			await harness.cleanup();
		}
	});
});
