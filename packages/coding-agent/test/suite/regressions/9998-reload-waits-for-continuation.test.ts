/**
 * A run that stops for a compaction goes on by itself afterwards. A config reload must not come between the two: the
 * extension that sends the continuation forgets it on a reload, and the session would wait for input (senpi#9998).
 */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import {
	createReductionHandoff,
	REDUCTION_RESUME_TYPE,
} from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import configReloadExtension from "../../../src/core/extensions/builtin/config-reload/index.ts";
import type {
	WatchClock,
	WatchEventListener,
} from "../../../src/core/extensions/builtin/config-reload/watch-engine.ts";
import { createHarness, type Harness } from "../harness.ts";
import { answer } from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

const live: Harness[] = [];
afterEach(() => {
	for (const harness of live.splice(0)) harness.cleanup();
});

/** A clock whose timers run only when the test says so. */
function manualClock() {
	const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
	const clock: WatchClock = {
		setTimeout: (callback) => {
			const timer = setTimeout(() => {}, 0);
			timers.set(timer, callback);
			return timer;
		},
		clearTimeout: (timer) => void timers.delete(timer),
	};
	const fire = () => {
		const due = [...timers.values()];
		timers.clear();
		for (const callback of due) callback();
	};
	return { clock, fire };
}

/** A run that a compaction stopped; `inTheGap` runs when the compaction is over and the continuation not yet sent. */
async function stoppedRun(inTheGap: (harness: Harness) => Promise<void> | void, options: { cancel?: boolean } = {}) {
	const agentDir = makeTempDir(join(tmpdir(), "reload-gap-"));
	const { clock, fire } = manualClock();
	const listeners = new Map<string, Set<WatchEventListener>>();
	const starts: { reason: string; modelCalls: number }[] = [];
	const reloaded = Promise.withResolvers<void>();
	let monitors!: (activeCount: number) => void;
	let handoff!: ReturnType<typeof createReductionHandoff>;
	const harness = await createHarness({
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 1 } },
		fauxStreamOptions: { tokensPerSecond: 20 },
		extensionFactories: [
			(pi) => {
				handoff = createReductionHandoff(pi, "reduce");
				monitors = (activeCount) => pi.events.emit("terminal_monitor_state", { activeCount });
				pi.on("session_start", (event) => {
					starts.push({ reason: event.reason, modelCalls: harness.faux.state.callCount });
					handoff.reset();
					if (event.reason === "reload") reloaded.resolve();
				});
				pi.on("session_shutdown", () => handoff.reset());
				pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
					options.cancel
						? { cancel: true }
						: { compaction: { summary: "summary", firstKeptEntryId, tokensBefore, details: {} } },
				);
				pi.on("session_compact", () => inTheGap(harness));
			},
			(pi) =>
				configReloadExtension(pi, {
					agentDir,
					clock,
					subscribe: (path, listener) => {
						const subscribers = listeners.get(resolve(path)) ?? new Set();
						listeners.set(resolve(path), subscribers.add(listener));
						return () => void subscribers.delete(listener);
					},
				}),
		],
	});
	live.push(harness);
	const { session, sessionManager } = harness;
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
	sessionManager.appendMessage(answer("earlier answer"));
	await session.refreshContext();
	const reload = async () => void (await session.reload());
	const other = async () => ({ cancelled: false });
	await session.bindExtensions({
		mode: "rpc",
		shutdownHandler: () => {},
		commandContextActions: {
			waitForIdle: () => session.waitForIdle(),
			newSession: other,
			fork: other,
			navigateTree: other,
			editAssistantMessage: other,
			editUserMessage: other,
			switchSession: other,
			reload,
		},
	});
	harness.setResponses([answer("a long answer that is still streaming ".repeat(20)), answer("CONTINUED")]);
	const streaming = new Promise<void>((done) => {
		session.subscribe((event) => event.type === "message_update" && done());
	});
	const ended = new Promise<void>((done) => {
		session.subscribe((event) => event.type === "compaction_end" && done());
	});
	const compact = async () => {
		session.prompt("send the reply").catch(() => undefined);
		await within(streaming, 10_000, "the answer's first words");
		handoff.request(harness.getExtensionRunner().createContext());
		await within(ended, 10_000, "the compaction");
		await session.waitForSettledSessionWork();
		await session.waitForIdle();
	};
	const editSettings = () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ quietStartup: true }));
		for (const listener of listeners.get(resolve(agentDir)) ?? []) listener("change", "settings.json");
	};
	const continued = async () =>
		(await sessionManager.getEntries()).some(
			(entry) => entry.type === "custom_message" && entry.customType === REDUCTION_RESUME_TYPE,
		);
	return { harness, compact, editSettings, fire, starts, continued, monitors, reloaded: reloaded.promise };
}

it("refuses a reload until the continuation of a compacted turn has begun, and takes it afterwards", async () => {
	const reloads: { cancelled: boolean }[] = [];
	const run = await stoppedRun(async ({ session }) => {
		reloads.push(await session.checkReloadVeto(), await session.reload());
	});
	await run.compact();

	expect(reloads.map(({ cancelled }) => cancelled)).toEqual([true, true]);
	expect(await run.continued()).toBe(true);
	expect(run.harness.faux.state.callCount).toBe(2);
	expect((await run.harness.session.reload()).cancelled).toBe(false);
});

it("applies a settings edit made in the gap by itself, after the turn went on, with background monitors running", async () => {
	const run = await stoppedRun(async () => {
		run.monitors(2);
		run.editSettings();
		// The watcher's debounce ends, and the reload it asks for meets the gap.
		for (let step = 0; step < 3; step++) {
			run.fire();
			for (let turn = 0; turn < 50; turn++) await new Promise((done) => setImmediate(done));
		}
	});
	await run.compact();
	await within(run.reloaded, 10_000, "the reload");

	expect(await run.continued()).toBe(true);
	// The continuation had asked the model before the session started anew.
	expect(run.starts).toEqual([
		{ reason: "startup", modelCalls: 0 },
		{ reason: "reload", modelCalls: 2 },
	]);
});

it("doesn't refuse a reload after a cancelled compaction", async () => {
	const run = await stoppedRun(() => {}, { cancel: true });
	await run.compact();
	expect(await run.continued()).toBe(false);
	expect((await run.harness.session.reload()).cancelled).toBe(false);
});

it("takes a reload while a person's Stop holds the continuation", async () => {
	const run = await stoppedRun(({ session }) => void session.stop());
	await run.compact();
	expect((await run.harness.session.reload()).cancelled).toBe(false);
});
