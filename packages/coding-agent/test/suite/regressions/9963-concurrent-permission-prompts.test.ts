import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it } from "vitest";
import permissionSystemExtension from "../../../src/core/extensions/builtin/permission-system/index.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../harness.ts";
import { createFakeInteractiveMode } from "../helpers/ask-user-async-fake-mode.ts";

// senpi#9963: calls of one eval cell asked at the same time. The terminal shows one dialog, so each prompt dismissed the
// one before it, the dismissed one read as "Deny", and that refused every other call.

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
afterEach(() => harness?.cleanup());

const CALLS = 4;
const ENTER = "\r";
const DOWN = "\x1b[B";

/** Asks for all calls at once through the terminal's own dialogs, and answers with `keys` once every call has asked. */
async function callsAtOnce(keys: readonly string[]) {
	const allAsked = Promise.withResolvers<void>();
	let asked = 0;
	harness = await createHarness({
		extensionFlagValues: new Map([["permission-preset", "read-only"]]),
		extensionFactories: [
			permissionSystemExtension,
			(pi) => {
				pi.events.on("permission_asked", () => {
					asked++;
					if (asked === CALLS) allAsked.resolve();
				});
			},
		],
	});
	const fake = createFakeInteractiveMode();
	const dialogs = fake as unknown as { extensionSelector?: { handleInput(data: string): void } };
	const ui = fake.createExtensionUIContext();
	let prompts = 0;
	const runner = harness.getExtensionRunner();
	runner.setUIContext(
		{
			...ui,
			select: (title, options, opts) => {
				prompts++;
				const answer = ui.select(title, options, opts);
				void allAsked.promise.then(() => {
					for (const key of keys) dialogs.extensionSelector?.handleInput(key);
				});
				return answer;
			},
		},
		"tui",
	);
	await runner.emit({ type: "session_start", reason: "startup" });
	const results = await Promise.all(
		Array.from({ length: CALLS }, (_, index) =>
			runner.emitToolCall({
				type: "tool_call",
				toolCallId: `call-${index}`,
				toolName: "bash",
				input: { command: `touch probe-${index}` },
			}),
		),
	);
	return { blocked: results.filter((result) => result?.block === true).length, prompts };
}

it("asks for each of several calls and runs every one the user allows", async () => {
	expect(await callsAtOnce([ENTER])).toEqual({ blocked: 0, prompts: CALLS });
});

it("asks for the calls that wait no more once the user denies one", async () => {
	expect(await callsAtOnce([DOWN, DOWN, ENTER])).toEqual({ blocked: CALLS, prompts: 1 });
});
