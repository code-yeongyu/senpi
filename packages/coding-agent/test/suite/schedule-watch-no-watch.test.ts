import { EventEmitter } from "node:events";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPasses, type ScheduleRunEvent } from "../../src/cli/schedule-watch.ts";
import { createScheduledJob } from "../../src/core/extensions/builtin/schedule/store.ts";

const limitError = () => Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });

describe.skipIf(process.platform === "win32")("senpi schedule run --watch when no file watch is left", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "schedule-no-watch-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		rmSync(dir, { recursive: true, force: true });
	});

	/** The first pass delivers one job. The second job is created after that pass, so only the poll can find it. */
	async function runUntilFired(watch: () => fs.FSWatcher): Promise<ScheduleRunEvent[]> {
		vi.spyOn(fs, "watch").mockImplementation(watch);
		syncBuiltinESMExports();
		const events: ScheduleRunEvent[] = [];
		const stop = new AbortController();
		const createDueJob = () =>
			createScheduledJob(
				dir,
				{ sessionId: "s", sessionFile: null, cwd: dir, prompt: "p", dueAt: 1, everyMs: null },
				1,
			);
		await createDueJob();
		let fired = 0;
		const emit = (event: ScheduleRunEvent) => {
			events.push(event);
			if (event.event !== "fired") return;
			if (++fired === 1) void createDueJob();
			else stop.abort();
		};
		const options = { watch: true, exec: "cat > /dev/null", pollSeconds: 1, timeoutSeconds: 20, concurrency: 1 };
		await runPasses(dir, options, emit, stop.signal);
		return events;
	}

	it("starts, says so once and delivers at the next poll when the watch is refused", async () => {
		const events = await runUntilFired(() => {
			throw limitError();
		});
		expect(events.filter((event) => event.event === "watch_error")).toEqual([
			{ event: "watch_error", error: "EMFILE: too many open files, watch" },
		]);
		expect(events.at(-1)?.event).toBe("stopped");
	});

	it("goes on when the watch fails later", async () => {
		const events = await runUntilFired(() => {
			const watcher = Object.assign(new EventEmitter(), { close: () => {} });
			queueMicrotask(() => watcher.emit("error", limitError()));
			return watcher as unknown as fs.FSWatcher;
		});
		expect(events.filter((event) => event.event === "watch_error")).toHaveLength(1);
		expect(events.at(-1)?.event).toBe("stopped");
	});
});
