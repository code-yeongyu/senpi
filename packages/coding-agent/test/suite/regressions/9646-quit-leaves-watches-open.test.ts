import { EventEmitter } from "node:events";
import fs, { mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { createFsWatchEventSource } from "../../../src/core/extensions/builtin/config-reload/watch-event-source.ts";
import {
	createNodeLiveTimer,
	registerLiveDelivery,
} from "../../../src/core/extensions/builtin/schedule/live-delivery.ts";
import { FileMonitorSource } from "../../../src/core/extensions/builtin/terminal/file-monitor-source.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { keepHolderRecordPublished, stopKeepingHolderRecord } from "../../../src/core/session-holder-republish.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

class ProcessExitError extends Error {}

class RecordingWorker extends EventEmitter {
	readonly commands: Array<{ readonly kind: string; readonly id: number }> = [];
	readonly terminate = vi.fn(async () => 0);
	postMessage(command: unknown): void {
		this.commands.push(command as { kind: string; id: number });
	}
}

const shutdown = Reflect.get(InteractiveMode.prototype, "shutdown") as (this: unknown) => Promise<void>;

function createShutdownContext(dispose: () => Promise<void>) {
	return {
		isShuttingDown: false,
		settingsManager: SettingsManager.inMemory(),
		runtimeHost: { dispose },
		ui: { terminal: { drainInput: async () => {} } },
		themeController: { disableAutoSync: () => {} },
		stop: () => {},
		sessionManager: { isPersisted: () => false },
	};
}

async function openFileMonitor(cwd: string): Promise<FileMonitorSource> {
	const source = new FileMonitorSource(
		{
			emit: () => {},
			emitRaw: () => {},
			ended: () => {},
			changed: () => {},
			runawayGuard: () => ({ linesPerMinute: 1, minutes: 1 }),
		},
		undefined,
	);
	await source.registerFile({ description: "a file", path: "a.txt", event: "create", timeoutMs: 30_000, cwd });
	return source;
}

async function openLiveDelivery(agentDir: string): Promise<() => Promise<void>> {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, handler),
	};
	registerLiveDelivery(pi as unknown as ExtensionAPI, { now: Date.now, timer: createNodeLiveTimer });
	const ctx = { mode: "tui", agentDir, sessionManager: { getSessionId: () => "s" }, ui: { notify: () => {} } };
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);
	return async () => handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
}

function openHolderRecord(sessionDir: string): string {
	const record = join(sessionDir, "session-holders", "s", "1.json");
	mkdirSync(join(record, ".."), { recursive: true });
	keepHolderRecordPublished(record, "{}", join(sessionDir, "s.jsonl"));
	return record;
}

describe("file watches at quit", () => {
	let closes: Array<ReturnType<typeof vi.fn>>;

	beforeEach(() => {
		closes = [];
		vi.spyOn(fs, "watch").mockImplementation((() => {
			const close = vi.fn();
			closes.push(close);
			return Object.assign(new EventEmitter(), { close });
		}) as unknown as typeof fs.watch);
		syncBuiltinESMExports();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it("are closed before a quit and left to the process exit during one", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const dir = makeTempDir(join(tmpdir(), "senpi-quit-watches-"));

		(await openFileMonitor(dir)).dispose();
		expect(closes.map((close) => close.mock.calls.length)).toEqual([1]);
		closes.length = 0;

		const worker = new RecordingWorker();
		const onConfigEvent = vi.fn();
		const unsubscribeConfig = createFsWatchEventSource(undefined, {
			platform: "darwin",
			createRecursiveWorker: () => worker,
		})("/agent/extensions", onConfigEvent);
		const fileMonitor = await openFileMonitor(dir);
		const stopLiveDelivery = await openLiveDelivery(dir);
		const holderRecord = openHolderRecord(dir);
		expect(closes).toHaveLength(4);

		const context = createShutdownContext(async () => {
			fileMonitor.dispose();
			await stopLiveDelivery();
			stopKeepingHolderRecord(holderRecord);
			await unsubscribeConfig();
		});
		await expect(shutdown.call(context)).rejects.toThrow(ProcessExitError);

		expect(closes.map((close) => close.mock.calls.length)).toEqual([0, 0, 0, 0]);
		expect(worker.terminate).not.toHaveBeenCalled();
		expect(worker.commands.map((command) => command.kind)).toEqual(["watch"]);
		worker.emit("message", {
			kind: "events",
			id: worker.commands[0]?.id,
			events: [{ eventType: "change", filename: "a.ts" }],
		});
		expect(onConfigEvent).not.toHaveBeenCalled();
	});
});
