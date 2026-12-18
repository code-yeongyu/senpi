import { setKeybindings, Text } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionUIContext } from "../../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createFakeInteractiveMode } from "../helpers/ask-user-async-fake-mode.ts";

import { createTuiLifecycle, invoke } from "../tui-lifecycle-harness.ts";

// senpi#6470: a host dialog removed without its own callbacks (replaced by another dialog or selector, or hidden by
// resetExtensionUI) never settled, so withBlockedHostDialog's `herdr:blocked` pair never closed and the pane stayed
// blocked with no dialog on screen.

type BlockedEvent = { active: boolean; id: string; label?: string };

const UNSETTLED = Symbol("unsettled");

/** The promise's value once pending callbacks have run, or UNSETTLED: an unsettled dialog fails at once instead of hanging. */
function settled<T>(promise: Promise<T>): Promise<T | typeof UNSETTLED> {
	return Promise.race([promise, new Promise<typeof UNSETTLED>((resolve) => setImmediate(() => resolve(UNSETTLED)))]);
}

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

let cleanups: Array<() => void> = [];
afterEach(() => {
	for (const clean of cleanups.splice(0).reverse()) clean();
	cleanups = [];
});

function host() {
	const fake = createFakeInteractiveMode();
	const internals = fake as unknown as {
		extensionSelector?: { handleInput(data: string): void };
		extensionEditor?: { handleInput(data: string): void };
		extensionInput?: { handleInput(data: string): void };
		hideExtensionSelector(): void;
		showSelector(create: (done: () => void) => { component: Text; focus: Text }): void;
	};
	const ui = fake.createExtensionUIContext();
	const blocked = () =>
		fake.session.emitExtensionEvent.mock.calls
			.filter(([channel]) => channel === "herdr:blocked")
			.map(([, data]) => data as BlockedEvent);
	const open = () => {
		const ids = new Set<string>();
		for (const event of blocked()) {
			if (event.active) ids.add(event.id);
			else ids.delete(event.id);
		}
		return ids;
	};
	return { fake, internals, ui, blocked, open };
}

describe("senpi#6470 a dismissed host dialog releases its herdr block", () => {
	it("a select replaced by another select settles as dismissed and closes its block", async () => {
		const h = host();
		const first = h.ui.select("Dialog A", ["a1", "a2"]);
		const second = h.ui.select("Dialog B", ["b1", "b2"]);

		expect(await settled(first)).toBeUndefined();
		expect(h.open().size).toBe(1);

		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(second)).toBe("b1");
		expect(h.open().size).toBe(0);
		expect(h.blocked().filter((event) => event.active)).toHaveLength(2);
	});

	it("an input replaced by a confirm settles as dismissed and closes its block", async () => {
		const h = host();
		const input = h.ui.input("Name?");
		const confirm = h.ui.confirm("Sure?", "");

		expect(await settled(input)).toBeUndefined();
		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(confirm)).toBe(true);
		expect(h.open().size).toBe(0);
	});

	it("a select hidden from outside its callbacks settles as dismissed", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1"]);

		h.internals.hideExtensionSelector();
		expect(await settled(pending)).toBeUndefined();
		expect(h.open().size).toBe(0);
	});

	it("a built-in selector replacing a dialog settles it as dismissed", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1"]);

		const component = new Text("built-in", 0, 0);
		h.internals.showSelector(() => ({ component, focus: component }));
		expect(await settled(pending)).toBeUndefined();
		expect(h.open().size).toBe(0);
	});

	it("an answered select still resolves with its choice", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1", "a2"]);

		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(pending)).toBe("a1");
		expect(h.blocked()).toHaveLength(2);
		expect(h.open().size).toBe(0);
	});

	it("settles an input displaced by a custom component without moving focus back to the composer", async () => {
		const h = host();
		const controller = new AbortController();
		const pending = h.ui.input("Text", undefined, { signal: controller.signal });
		const panel = new Text("Replacement", 0, 0);
		let close: (() => void) | undefined;
		const custom = h.ui.custom<void>((_tui, _theme, _keys, done) => {
			close = done;
			return panel;
		});

		expect(await settled(pending)).toBeUndefined();
		controller.abort();
		expect(h.fake.ui.getFocusedComponent()).toBe(panel);
		expect(h.open().size).toBe(0);
		close?.();
		await custom;
	});

	it("an old editor cannot dismiss or answer its replacement", async () => {
		const h = host();
		const first = h.ui.editor("Draft", "old");
		const old = h.internals.extensionEditor;
		expect(old).toBeDefined();
		const second = h.ui.select("Still waiting", ["keep"]);
		expect(await settled(first)).toBeUndefined();

		old?.handleInput("\r");
		expect(h.fake.session.admitHumanAnswer).not.toHaveBeenCalled();
		expect(h.fake.ui.getFocusedComponent()).toBe(h.internals.extensionSelector);
		expect(h.open().size).toBe(1);
		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(second)).toBe("keep");
		expect(h.fake.session.admitHumanAnswer).toHaveBeenCalledTimes(1);
		expect(h.open().size).toBe(0);
	});

	it("removing an editor directly settles only its block, without restoring the composer", async () => {
		const h = host();
		const pending = h.ui.editor("Draft");
		h.fake.editorContainer.clear();
		expect(await settled(pending)).toBeUndefined();
		expect(h.open().size).toBe(0);
		expect(h.fake.editorContainer.children).toHaveLength(0);
		expect(h.internals.extensionEditor).toBeUndefined();
		expect(h.fake.session.admitHumanAnswer).not.toHaveBeenCalled();
	});

	it("aborting a replaced select leaves the next prompt answerable and closes each id once", async () => {
		const h = host();
		const controller = new AbortController();
		const select = h.ui.select("Permission", ["Allow"], { signal: controller.signal, toolCallId: "call" });
		const input = h.ui.input("Text");
		controller.abort();
		expect(await settled(select)).toBeUndefined();
		h.internals.extensionInput?.handleInput("a");
		h.internals.extensionInput?.handleInput("\r");
		expect(await settled(input)).toBe("a");
		const events = h.blocked();
		expect(events).toHaveLength(4);
		expect(events[0]).toMatchObject({ active: true, kind: "permission" });
		expect(events[2]).toEqual({ active: false, id: events[0]?.id });
		expect(events[3]).toEqual({ active: false, id: events[1]?.id });
	});

	it("closes a block on the same session when the host rebinds before the next microtask", async () => {
		const h = host();
		const previous = h.fake.session;
		const pending = h.ui.select("Dialog A", ["a"]);
		h.internals.hideExtensionSelector();
		h.fake.runtimeHost.session = createFakeInteractiveMode().session;
		expect(await settled(pending)).toBeUndefined();
		expect(previous.emitExtensionEvent).toHaveBeenCalledTimes(2);
		expect(h.fake.session.emitExtensionEvent).not.toHaveBeenCalled();
	});

	it("a pre-aborted replacement cannot remove a live private input or emit its value", async () => {
		const h = host();
		const secret = h.ui.input("Private", undefined, { secret: true });
		const input = h.internals.extensionInput;
		expect(input).toBeDefined();
		const cancelled = h.ui.input("Never mounted", undefined, { signal: AbortSignal.abort() });
		expect(await settled(cancelled)).toBeUndefined();
		expect(h.fake.ui.getFocusedComponent()).toBe(input);
		input?.handleInput("x");
		input?.handleInput("\r");
		expect(await settled(secret)).toBe("x");
		expect(h.blocked()).toHaveLength(2);
		expect(h.blocked()[0]?.label).toBe("Never mounted");
	});

	it("stopping an interactive session dismisses its outstanding confirm", async () => {
		const teardown: Array<() => unknown> = [];
		let pending: Promise<boolean> | undefined;
		try {
			const { mode } = await createTuiLifecycle(teardown);
			const ui = invoke(mode, "createExtensionUIContext") as ExtensionUIContext;
			pending = ui.confirm("Proceed?", "");
		} finally {
			for (const cleanup of teardown.reverse()) await cleanup();
		}
		expect(await settled(pending)).toBe(false);
	});

	it("keeps both answers when accepting a dialog synchronously opens the next question", async () => {
		const h = host();
		const first = h.ui.select("Ready?", ["yes"]);
		let next: Promise<string | undefined> | undefined;
		h.fake.session.admitHumanAnswer.mockImplementationOnce(() => {
			next = h.ui.select("Next", ["second"]);
		});
		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(first)).toBe("yes");
		expect(h.open().size).toBe(1);
		if (!next) throw new Error("Expected the next question to open");
		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(next)).toBe("second");
		expect(h.open().size).toBe(0);
	});

	it("releases the shared input slot when a question replaces the rename prompt", async () => {
		const teardown: Array<() => unknown> = [];
		try {
			const { mode } = await createTuiLifecycle(teardown);
			const ui = invoke(mode, "createExtensionUIContext") as ExtensionUIContext;
			invoke(mode, "showSessionRenameInput");
			expect(Reflect.get(mode, "extensionInput")).toBeDefined();
			const pending = ui.select("Continue?", ["yes"]);
			expect(Reflect.get(mode, "extensionInput")).toBeUndefined();
			invoke(mode, "hideExtensionSelector");
			expect(await settled(pending)).toBeUndefined();
		} finally {
			for (const cleanup of teardown.reverse()) await cleanup();
		}
	});
});
