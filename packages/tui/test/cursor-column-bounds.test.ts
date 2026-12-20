import assert from "node:assert";
import { describe, it } from "node:test";
import { CURSOR_MARKER, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { LoggingVirtualTerminal, ROW_CLEAR, StaticComponent } from "./mux-scrollback-harness.ts";

// senpi#9128: xterm clamps an invalid cursor request, so check the wire as well as the resulting cell.
for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	describe(`${Screen.name} hardware cursor at the right edge`, () => {
		function start(width: number, height: number, line: string) {
			const terminal = new LoggingVirtualTerminal(width, height);
			const ui = new Screen(terminal, true);
			const component = new StaticComponent();
			component.lines = [line];
			ui.addChild(component);
			ui.start();
			return { terminal, ui, component };
		}

		function assertPosition(terminal: LoggingVirtualTerminal, column: number): void {
			const positions = terminal.getWrites().match(/\x1b\[(?:\d+;)?\d+[GH]/g);
			const expected = Screen === TuiMainScreen ? `\x1b[${column}G` : `\x1b[1;${column}H`;
			assert.strictEqual(positions?.at(-1), expected);
			assert.deepStrictEqual(terminal.getCursorPosition(), { x: column - 1, y: 0 });
		}

		for (const [width, text] of [
			[1, "x"],
			[5, "A한글"],
		] as const) {
			it(`parks after ${text} on the last cell of a ${width}×1 screen`, async () => {
				const { terminal, ui } = start(width, 1, `${text}${CURSOR_MARKER}`);
				try {
					ui.renderNow();
					assert.deepStrictEqual(await terminal.flushAndGetViewport(), [text]);
					assertPosition(terminal, width);
				} finally {
					ui.stop({ preserveScreen: true });
				}
			});
		}

		it("restores the logical insertion column when a clipped row fits again", async () => {
			const { terminal, ui } = start(7, 2, `ABCDE${CURSOR_MARKER}`);
			try {
				ui.renderNow();
				await terminal.flush();
				assertPosition(terminal, 6);
				for (const [width, column] of [
					[3, 3],
					[5, 5],
					[7, 6],
				] as const) {
					terminal.clearWrites();
					terminal.resize(width, 2);
					ui.renderNow();
					await terminal.flush();
					assertPosition(terminal, column);
				}
				assert.deepStrictEqual(terminal.getViewport(), ["ABCDE", ""]);
			} finally {
				ui.stop({ preserveScreen: true });
			}
		});

		it("moves only when the physical column changes", async () => {
			const { terminal, ui, component } = start(5, 2, `ABCD${CURSOR_MARKER}E`);
			async function render(line: string): Promise<string> {
				terminal.clearWrites();
				component.lines = [line];
				ui.renderNow();
				assert.deepStrictEqual(await terminal.flushAndGetViewport(), ["ABCDE", ""]);
				return terminal.getWrites();
			}
			try {
				ui.renderNow();
				await terminal.flush();
				assertPosition(terminal, 5);
				assert.strictEqual(await render(`ABCDE${CURSOR_MARKER}`), "");
				assert.ok(!(await render(`AB${CURSOR_MARKER}CDE`)).includes(ROW_CLEAR));
				assertPosition(terminal, 3);
				assert.ok(!(await render(`ABCDE${CURSOR_MARKER}`)).includes(ROW_CLEAR));
				assertPosition(terminal, 5);
				assert.strictEqual(await render(`ABCDE${CURSOR_MARKER}`), "");
			} finally {
				ui.stop({ preserveScreen: true });
			}
		});
	});
}
