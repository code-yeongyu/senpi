import assert from "node:assert";
import { describe, it, type TestContext } from "node:test";
import { Text } from "../src/components/text.ts";
import type { Terminal } from "../src/terminal.ts";
import { steadyInterval, TICKER_GRID_MS, TickerClock } from "../src/ticker-clock.ts";
import { TUI } from "../src/tui.ts";

interface TickerSpec {
	readonly name: string;
	readonly periodMs: number;
	readonly startMs: number;
}

/** The interactive-mode tickers in start order, on scattered phases; the shimmer starts the clock. */
const TICKERS: readonly TickerSpec[] = [
	{ name: "working-row shimmer", periodMs: 32, startMs: 0 },
	{ name: "working-row dots", periodMs: 600, startMs: 0 },
	{ name: "tool card spinner 1", periodMs: 80, startMs: 3 },
	{ name: "hook-status row", periodMs: 32, startMs: 5 },
	{ name: "todo strike", periodMs: 65, startMs: 9 },
	{ name: "tool card spinner 2", periodMs: 80, startMs: 17 },
	{ name: "eval row", periodMs: 100, startMs: 23 },
	{ name: "tool card spinner 3", periodMs: 80, startMs: 41 },
];

/** The shimmer, the hook-status row and the three tool card spinners. */
const ROW_TICKERS = TICKERS.filter((spec) => spec.periodMs === 32 || spec.periodMs === 80);

/** Fakes the timers and `Date`, with `performance.now()` reading the same fake time. */
function useFakeTime(t: TestContext): void {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
	t.mock.method(performance, "now", () => Date.now());
}

/** Advances one millisecond at a time, so every timer callback reads its own due time. */
function advanceTo(t: TestContext, ms: number): void {
	while (Date.now() < ms) t.mock.timers.tick(1);
}

/** As `advanceTo`, letting each render a timer requests (through `process.nextTick`) schedule itself. */
async function pumpTo(t: TestContext, ms: number): Promise<void> {
	while (Date.now() < ms) {
		t.mock.timers.tick(1);
		await new Promise<void>((resolve) => process.nextTick(resolve));
	}
}

interface StepTimes {
	readonly interval: number[];
	readonly clock: number[];
}

function startOnIntervalAndClock(clock: TickerClock, periodMs: number): StepTimes & { stop(): void } {
	const interval: number[] = [];
	const onClock: number[] = [];
	const timer = setInterval(() => interval.push(Date.now()), periodMs);
	const ticker = clock.every(periodMs, () => onClock.push(Date.now()));
	return {
		interval,
		clock: onClock,
		stop() {
			clearInterval(timer);
			ticker.stop();
		},
	};
}

function countUpTo(times: readonly number[], ms: number): number {
	return times.filter((time) => time <= ms).length;
}

/** The first grid tick at or after `ms`; the shimmer starts the clock at 0, so the grid is every multiple of 32. */
function closingTick(ms: number): number {
	return Math.ceil(ms / TICKER_GRID_MS) * TICKER_GRID_MS;
}

/**
 * Counts the synchronized frames written to it and owns no timers: the xterm emulator schedules zero-delay timers
 * from inside render callbacks, which the node:test timer mock can run out of order.
 */
class FrameCountingTerminal implements Terminal {
	frames = 0;
	readonly columns = 60;
	readonly kittyProtocolActive = false;
	readonly rows: number;
	constructor(rows: number) {
		this.rows = rows;
	}
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.frames += data.split("\x1b[?2026h").length - 1;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
}

interface FrameRun {
	readonly frames: number;
	readonly steps: readonly number[];
}

/**
 * Animates one row per ticker in a real TUI for `windowMs` and counts the frames it writes. Each step changes its
 * row and requests a render, as the interactive tickers do.
 */
async function animateRows(
	t: TestContext,
	specs: readonly TickerSpec[],
	start: (periodMs: number, step: () => void) => { stop(): void },
	windowMs: number,
): Promise<FrameRun> {
	const terminal = new FrameCountingTerminal(specs.length + 2);
	const tui = new TUI(terminal);
	const rows = specs.map((spec) => new Text(`${spec.name} 0`, 0, 0));
	for (const row of rows) tui.addChild(row);
	tui.start();
	await pumpTo(t, Date.now() + 200);
	const framesBefore = terminal.frames;
	const steps = specs.map(() => 0);
	const tickers: Array<{ stop(): void }> = [];
	const origin = Date.now();
	for (const [index, spec] of specs.entries()) {
		await pumpTo(t, origin + spec.startMs);
		tickers.push(
			start(spec.periodMs, () => {
				steps[index] = (steps[index] ?? 0) + 1;
				rows[index]?.setText(`${spec.name} ${steps[index]}`);
				tui.requestRender();
			}),
		);
	}
	await pumpTo(t, origin + windowMs);
	const stepsInWindow = [...steps];
	// The render the window's last steps requested lands within one throttle interval.
	await pumpTo(t, origin + windowMs + 16);
	const frames = terminal.frames - framesBefore;
	for (const ticker of tickers) ticker.stop();
	tui.stop();
	return { frames, steps: stepsInWindow };
}

describe("TickerClock", () => {
	it("gives every ticker the steps of its own interval timer, each less than one grid tick late", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const runs: Array<StepTimes & { stop(): void }> = [];
		for (const spec of TICKERS) {
			advanceTo(t, spec.startMs);
			runs.push(startOnIntervalAndClock(clock, spec.periodMs));
		}
		advanceTo(t, closingTick(30_000));

		for (const [index, spec] of TICKERS.entries()) {
			const run = runs[index];
			assert.ok(run);
			for (const windowMs of [1_000, 5_000, 30_000]) {
				// At the tick that closes the window every step due inside it has run, and none past it.
				const closedAt = closingTick(windowMs);
				const expected = Math.floor((closedAt - spec.startMs) / spec.periodMs);
				assert.equal(countUpTo(run.interval, closedAt), expected, `${spec.name}: interval steps by ${closedAt} ms`);
				assert.equal(countUpTo(run.clock, closedAt), expected, `${spec.name}: clock steps by ${closedAt} ms`);
			}
			// A shift under one grid tick, with periods of at least one, keeps the clock at most one step behind.
			for (const [step, due] of run.interval.entries()) {
				const shiftMs = (run.clock[step] ?? Number.NaN) - due;
				assert.ok(
					shiftMs >= 0 && shiftMs < TICKER_GRID_MS,
					`${spec.name}: step ${step} due ${due} moved ${shiftMs} ms`,
				);
			}
		}
		for (const run of runs) run.stop();
	});

	it("runs every step due by a tick in that tick, on the shimmer's grid", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const runs: Array<StepTimes & { stop(): void }> = [];
		for (const spec of TICKERS) {
			advanceTo(t, spec.startMs);
			runs.push(startOnIntervalAndClock(clock, spec.periodMs));
		}
		advanceTo(t, 5_000);

		const clockTimes = new Set(runs.flatMap((run) => run.clock));
		const intervalTimes = new Set(runs.flatMap((run) => run.interval));
		for (const time of clockTimes)
			assert.equal(time % TICKER_GRID_MS, 0, `a clock step ran off the grid at ${time} ms`);
		// One wake per shimmer frame: 156 grid ticks in 5 s, against a wake for nearly every step of every interval.
		assert.equal(clockTimes.size, Math.floor(5_000 / TICKER_GRID_MS));
		assert.ok(intervalTimes.size > 3 * clockTimes.size, `${intervalTimes.size} interval wakes`);
		for (const run of runs) run.stop();
	});

	it("paints the shimmer, the hook row and three spinners in one frame per grid tick", async (t) => {
		useFakeTime(t);
		const specs = ROW_TICKERS;
		// The shimmer's first step opens the grid, so a window of whole ticks ends on one.
		const windowMs = closingTick(5_000);
		const own = await animateRows(
			t,
			specs,
			(periodMs, step) => {
				const timer = setInterval(step, periodMs);
				return { stop: () => clearInterval(timer) };
			},
			windowMs,
		);
		const clock = new TickerClock();
		const shared = await animateRows(t, specs, (periodMs, step) => clock.every(periodMs, step), windowMs);

		assert.deepEqual(shared.steps, own.steps);
		// The shared run paints each of its grid ticks once: every step reaches the screen, one frame per tick.
		assert.equal(shared.frames, windowMs / TICKER_GRID_MS);
		assert.ok(
			shared.frames * 1.5 < own.frames,
			`${own.frames} frames on interval timers against ${shared.frames} on the clock in ${windowMs} ms`,
		);
	});

	it("keeps every ticker's steps when one stops and starts again mid-run", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer = startOnIntervalAndClock(clock, 32);
		advanceTo(t, 3);
		const steady = startOnIntervalAndClock(clock, 80);
		advanceTo(t, 7);
		const first = startOnIntervalAndClock(clock, 80);
		advanceTo(t, 1_234);
		first.stop();
		advanceTo(t, 2_345);
		const second = startOnIntervalAndClock(clock, 80);
		advanceTo(t, closingTick(5_000));

		for (const run of [shimmer, steady, first, second]) {
			assert.equal(run.clock.length, run.interval.length);
			for (const [step, due] of run.interval.entries()) {
				const shiftMs = (run.clock[step] ?? Number.NaN) - due;
				assert.ok(shiftMs >= 0 && shiftMs < TICKER_GRID_MS, `step ${step} due ${due} moved ${shiftMs} ms`);
			}
		}
		assert.equal(first.clock.length, Math.floor((1_234 - 7) / 80));
		assert.equal(second.clock.length, Math.floor((closingTick(5_000) - 2_345) / 80));
		for (const run of [shimmer, steady, second]) run.stop();
	});

	it("never steps a stopped ticker, even with a step waiting for its tick", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer = clock.every(32, () => {});
		let steps = 0;
		const spinner = clock.every(80, () => {
			steps += 1;
		});
		advanceTo(t, 81);
		spinner.stop();
		advanceTo(t, 1_000);

		// The step due at 80 ms waits for the tick at 96 ms; the stop at 81 ms replaces what it would have painted.
		assert.equal(steps, 0);
		shimmer.stop();
	});

	it("lets a step stop its own ticker and start another", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer = clock.every(32, () => {});
		const later: number[] = [];
		let follower: { stop(): void } | undefined;
		let steps = 0;
		const leader = clock.every(65, () => {
			steps += 1;
			if (steps < 3) return;
			leader.stop();
			follower = clock.every(80, () => later.push(Date.now()));
		});
		advanceTo(t, 1_000);

		assert.equal(steps, 3);
		// The leader's third step is due at 195 ms and runs at 224 ms; the follower then steps 80 ms on, on the grid.
		assert.deepEqual(later.slice(0, 3), [closingTick(224 + 80), closingTick(224 + 160), closingTick(224 + 240)]);
		follower?.stop();
		shimmer.stop();
	});

	it("starts a lone ticker's grid at its first step, so that step is on time", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		advanceTo(t, 13);
		const times: number[] = [];
		const ticker = clock.every(80, () => times.push(Date.now()));
		advanceTo(t, 400);

		assert.deepEqual(times, [93, 189, 253, 349]);
		ticker.stop();
	});

	it("puts a ticker's steps on its content's boundaries when given a phase", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer = clock.every(32, () => {});
		advanceTo(t, 10);
		const times: number[] = [];
		// The content started 30 ms ago, so its 100 ms boundaries fall at 80, 180, 280 and 380 ms.
		const ticker = clock.every(100, () => times.push(Date.now()), 30);
		advanceTo(t, 400);

		assert.deepEqual(times, [96, 192, 288, 384]);
		ticker.stop();
		shimmer.stop();
	});

	it("keeps an interval timer for a ticker faster than the grid", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer = clock.every(32, () => {});
		advanceTo(t, 3);
		const times: number[] = [];
		const ticker = clock.every(5, () => times.push(Date.now()));
		advanceTo(t, 30);

		assert.deepEqual(times, [8, 13, 18, 23, 28]);
		ticker.stop();
		shimmer.stop();
	});

	it("steps each ticker once after a stalled event loop and keeps its phase", (t) => {
		useFakeTime(t);
		const clock = new TickerClock();
		const shimmer: number[] = [];
		const spinner: number[] = [];
		const shimmerTicker = clock.every(32, () => shimmer.push(Date.now()));
		const spinnerTicker = clock.every(80, () => spinner.push(Date.now()));
		advanceTo(t, 100);
		// One jump: every timer callback inside it reads the end time, as after a blocked event loop.
		t.mock.timers.tick(500);
		const resumedShimmer = shimmer.length;
		const resumedSpinner = spinner.length;
		advanceTo(t, 700);

		assert.deepEqual(shimmer.slice(resumedShimmer - 1), [600, 608, 640, 672]);
		assert.deepEqual(spinner.slice(resumedSpinner - 1), [600, 640]);
		shimmerTicker.stop();
		spinnerTicker.stop();
	});

	it("unrefs its timer and holds none while no ticker runs", (t) => {
		// Real timers: the node:test timer mock ignores unref.
		const setTimeoutCalls = t.mock.method(globalThis, "setTimeout");
		const clearTimeoutCalls = t.mock.method(globalThis, "clearTimeout");
		const clock = new TickerClock();
		const first = clock.every(80, () => {});
		const second = clock.every(65, () => {});
		first.stop();
		second.stop();

		const timers = setTimeoutCalls.mock.calls.map((call) => call.result);
		assert.ok(timers.length > 0);
		for (const timer of timers) assert.equal(timer?.hasRef(), false);
		assert.equal(clearTimeoutCalls.mock.calls.at(-1)?.arguments[0], timers.at(-1));
	});
});

describe("steadyInterval", () => {
	it("keeps its rate when every timer fires late, and skips the steps of a blocked event loop", (t) => {
		let now = 0;
		let pending: { readonly run: () => void; readonly delay: number } | undefined;
		t.mock.method(performance, "now", () => now);
		t.mock.method(globalThis, "setTimeout", (run: () => void, delay: number) => {
			pending = { run, delay };
			return { unref: () => {} };
		});
		let steps = 0;
		const fire = (lateMs: number): void => {
			const timer = pending;
			assert.ok(timer);
			now += timer.delay + lateMs;
			timer.run();
		};
		steadyInterval(10, () => steps++);
		for (let count = 0; count < 200; count++) fire(0.7);
		assert.strictEqual(steps, 200);
		assert.ok(Math.abs(now - 2000) < 2, `200 steps of 10 ms took ${now} ms`);

		fire(55);
		assert.strictEqual(steps, 201);
		assert.strictEqual(pending?.delay, 10, "the step the block covered does not run late");
	});
});
