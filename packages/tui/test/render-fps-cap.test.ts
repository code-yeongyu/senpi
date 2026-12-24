import assert from "node:assert";
import { createRequire, Module } from "node:module";
import { after, before, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import { type Component, TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

function flushNextTick(): Promise<void> {
	return new Promise((resolve) => process.nextTick(resolve));
}

function viewportHas(terminal: VirtualTerminal, text: string): boolean {
	return terminal.getViewport().some((line) => line.includes(text));
}

/** Deterministic: setTimeout and performance.now() are both mocked, no wall-clock is read. */
async function measureRenderIntervalMs(
	configure?: (tui: TUI) => void,
	create: (terminal: VirtualTerminal) => TUI = (terminal) => new TUI(terminal),
): Promise<number> {
	mock.timers.enable({ apis: ["setTimeout"], now: 1_000 });
	let fakeNow = 1_000;
	mock.method(performance, "now", () => fakeNow);
	// Advance both mocked clocks 1ms, then flush xterm's zero-delay parse timer and real nextTicks.
	const pump = async (): Promise<void> => {
		fakeNow += 1;
		mock.timers.tick(1);
		mock.timers.tick(0);
		await flushNextTick();
	};
	try {
		const terminal = new VirtualTerminal(80, 24);
		const tui = create(terminal);
		const component = new TestComponent();
		component.lines = ["first"];
		tui.addChild(component);
		configure?.(tui);
		tui.start();

		// First render: elapsed since t=0 exceeds any throttle interval, so it
		// fires as soon as timers advance and seeds lastRenderAt.
		let firstRendered = false;
		for (let waited = 0; waited < 200 && !firstRendered; waited++) {
			await pump();
			firstRendered = viewportHas(terminal, "first");
		}
		assert.ok(firstRendered, "initial render never happened");

		// Second render: time has not advanced since the last render, so
		// scheduleRender() applies the full throttle delay.
		tui.renderNow();
		component.lines = ["second"];
		tui.requestRender();
		await flushNextTick();
		for (let delay = 1; delay <= 200; delay++) {
			await pump();
			if (viewportHas(terminal, "second")) {
				tui.stop();
				return delay;
			}
		}
		assert.fail("throttled render never happened");
	} finally {
		mock.restoreAll();
		mock.timers.reset();
	}
}

describe("TUI render fps cap", () => {
	it("keeps the historic 16ms throttle by default", async () => {
		assert.strictEqual(await measureRenderIntervalMs(), 16);
	});

	it("keeps a 16ms interval at 60fps", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(60)), 16);
	});

	it("sets a 33ms interval at 30fps", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(30)), 33);
	});

	it("sets an 8ms interval at 120fps", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(120)), 8);
	});

	it("floors the interval (90fps -> 11ms)", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(90)), 11);
	});

	it("clamps sub-30fps values up to 30fps", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(29)), 33);
	});

	it("clamps above-120fps values down to 120fps", async () => {
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(121)), 8);
	});
});

describe("fullscreen render rate", { skip: !["arm64", "x64"].includes(process.arch) }, () => {
	const require = createRequire(import.meta.url);
	const modulePath = fileURLToPath(
		new URL(`../native/darwin/prebuilds/darwin-${process.arch}/darwin-platform.node`, import.meta.url),
	);
	const sshVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];
	const savedSsh = sshVariables.map((name) => [name, process.env[name]] as const);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const cached = require.cache[modulePath];
	let refreshRate = 0;
	let lookup = async (): Promise<number> => refreshRate;

	before(() => {
		const helper = new Module(modulePath);
		helper.exports = {
			getText: async () => null,
			getImage: async () => null,
			getDisplayRefreshRate: () => lookup(),
		};
		require.cache[modulePath] = helper;
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
		for (const name of sshVariables) delete process.env[name];
	});
	after(() => {
		if (cached) require.cache[modulePath] = cached;
		else delete require.cache[modulePath];
		if (platform) Object.defineProperty(process, "platform", platform);
		for (const [name, value] of savedSsh) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const fullscreen = (terminal: VirtualTerminal) => new TuiAltScreen(terminal);

	it("renders once per display refresh whatever rate is configured", async () => {
		refreshRate = 100;
		assert.strictEqual(await measureRenderIntervalMs(undefined, fullscreen), 10);
		assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(30), fullscreen), 10);
	});

	it("takes the configured rate as an upper limit over SSH", async () => {
		refreshRate = 100;
		process.env.SSH_CONNECTION = "client";
		try {
			assert.strictEqual(await measureRenderIntervalMs((tui) => tui.setMaxRenderFps(30), fullscreen), 33);
			// A change while it runs, after the lookup of the start has set the interval.
			const changeLater = (tui: TUI) => process.nextTick(() => tui.setMaxRenderFps(30));
			assert.strictEqual(await measureRenderIntervalMs(changeLater, fullscreen), 33);
			const tui = new TuiAltScreen(new VirtualTerminal(80, 24));
			tui.setMaxRenderFps(120);
			assert.strictEqual(tui.maxRenderFps, 60);
			tui.setMaxRenderFps(30);
			assert.strictEqual(tui.maxRenderFps, 30);
		} finally {
			delete process.env.SSH_CONNECTION;
		}
	});

	it("looks the display up again while keys arrive and on a resize, but not for the wheel or without the focus", async () => {
		let now = 1_000;
		mock.method(performance, "now", () => now);
		refreshRate = 120;
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		const rateAfter = async (input: () => void): Promise<number> => {
			input();
			await flushNextTick();
			return tui.maxRenderFps;
		};
		const wheel = () => terminal.sendInput("\x1b[<64;1;1M");
		const key = () => terminal.sendInput("x");
		try {
			assert.strictEqual(await rateAfter(() => {}), 120);
			refreshRate = 60;
			now += 4_000;
			assert.strictEqual(await rateAfter(key), 120);
			now += 2_000;
			assert.strictEqual(await rateAfter(wheel), 120);
			assert.strictEqual(await rateAfter(key), 60);

			refreshRate = 144;
			terminal.sendInput("\x1b[O");
			now += 6_000;
			assert.strictEqual(await rateAfter(key), 60);
			assert.strictEqual(await rateAfter(() => terminal.sendInput("\x1b[I")), 144);

			refreshRate = 75;
			terminal.resize(90, 24);
			assert.strictEqual(await rateAfter(() => tui.renderNow()), 75);
		} finally {
			tui.stop();
			mock.restoreAll();
		}
	});

	it("drops the result of a lookup that a newer one or a lost focus overtook", async () => {
		const pending: PromiseWithResolvers<number>[] = [];
		const immediate = lookup;
		lookup = () => {
			const request = Promise.withResolvers<number>();
			pending.push(request);
			return request.promise;
		};
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		const answer = async (index: number, rate: number): Promise<number> => {
			const request = pending[index];
			assert.ok(request);
			request.resolve(rate);
			await flushNextTick();
			return tui.maxRenderFps;
		};
		tui.start();
		try {
			terminal.sendInput("\x1b[I");
			assert.strictEqual(await answer(1, 144), 144);
			assert.strictEqual(await answer(0, 120), 144);
			terminal.sendInput("\x1b[I");
			terminal.sendInput("\x1b[O");
			assert.strictEqual(await answer(2, 75), 144);
		} finally {
			lookup = immediate;
			tui.stop();
		}
	});

	it("assumes 60Hz for an unknown rate and reads the rate again when the terminal regains focus", async () => {
		refreshRate = 0;
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		try {
			await flushNextTick();
			assert.strictEqual(tui.maxRenderFps, 60);
			refreshRate = 480;
			terminal.sendInput("\x1b[I");
			await flushNextTick();
			assert.strictEqual(tui.maxRenderFps, 480);
			process.env.SSH_CONNECTION = "client";
			terminal.sendInput("\x1b[I");
			await flushNextTick();
			assert.strictEqual(tui.maxRenderFps, 60);
		} finally {
			delete process.env.SSH_CONNECTION;
			tui.stop();
		}
	});
});
