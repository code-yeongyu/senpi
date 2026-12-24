import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFsWatchEventSource } from "../../../src/core/extensions/builtin/config-reload/watch-event-source.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { closeWatcher } from "../../../src/utils/fs-watch.ts";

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

describe("file watches at quit", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("are closed before a quit and left to the process exit during one", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const closedEarlier = { close: vi.fn() };
		closeWatcher(closedEarlier);
		expect(closedEarlier.close).toHaveBeenCalledTimes(1);

		const worker = new RecordingWorker();
		const onEvent = vi.fn();
		const unsubscribe = createFsWatchEventSource(undefined, {
			platform: "darwin",
			createRecursiveWorker: () => worker,
		})("/agent/extensions", onEvent);
		const openAtQuit = { close: vi.fn() };
		const context = createShutdownContext(async () => {
			closeWatcher(openAtQuit);
			await unsubscribe();
		});

		await expect(shutdown.call(context)).rejects.toThrow(ProcessExitError);

		expect(openAtQuit.close).not.toHaveBeenCalled();
		expect(worker.terminate).not.toHaveBeenCalled();
		expect(worker.commands.map((command) => command.kind)).toEqual(["watch"]);
		worker.emit("message", {
			kind: "events",
			id: worker.commands[0]?.id,
			events: [{ eventType: "change", filename: "a.ts" }],
		});
		expect(onEvent).not.toHaveBeenCalled();
	});
});
