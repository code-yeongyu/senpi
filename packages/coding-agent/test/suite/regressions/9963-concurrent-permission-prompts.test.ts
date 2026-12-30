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

/**
 * Asks for all calls at once through the terminal's own dialogs, and answers with `keys` once every call has asked.
 * `stopped` names a call that is stopped just before the first answer: the one whose prompt is open, or one that waits.
 */
async function callsAtOnce(keys: readonly string[], stopped?: "asking" | "waiting") {
	const calls = Array.from({ length: CALLS }, () => new AbortController());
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
				const isFirst = prompts === 1;
				void allAsked.promise.then(() => {
					const asking = Number(/probe-(\d)/.exec(title)?.[1]);
					if (isFirst && stopped) calls[stopped === "asking" ? asking : (asking + 1) % CALLS]?.abort();
					if (isFirst && stopped === "asking") return;
					for (const key of keys) dialogs.extensionSelector?.handleInput(key);
				});
				return answer;
			},
		},
		"tui",
	);
	await runner.emit({ type: "session_start", reason: "startup" });
	const results = await Promise.all(
		calls.map(({ signal }, index) =>
			runner.emitToolCall(
				{
					type: "tool_call",
					toolCallId: `call-${index}`,
					toolName: "bash",
					input: { command: `touch probe-${index}` },
				},
				{ signal },
			),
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

it.each([
	["asking", CALLS],
	["waiting", CALLS - 1],
] as const)("still asks for the other calls when one is stopped while it is %s", async (stopped, prompts) => {
	expect(await callsAtOnce([ENTER], stopped)).toEqual({ blocked: 1, prompts });
});
