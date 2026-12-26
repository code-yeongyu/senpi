// senpi#8804 regression: after an inactivity deadline stopped the turn, the TUI kept its animated "Working (...)" row
// and elapsed timer running for the 14 hours the stopped run stayed open, so the pane read as busy, not stopped. The
// stop must take the Working row down and say what happened and how to continue, until the next run starts.
import { stripVTControlCharacters } from "node:util";
import { Container, TUI } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../harness.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const STOPPED = "Stopped: no tool progress for 60 min - send a message to continue";

it("replaces the running Working row with the stopped state until the next run starts", async () => {
	initTheme("dark");
	const harness = await createHarness();
	cleanups.push(harness.cleanup);
	const runtime = Object.assign(Object.create(AgentSessionRuntime.prototype), { _session: harness.session });
	const mode = new InteractiveMode(runtime);
	const ui = new TUI(new VirtualTerminal(120, 40));
	Reflect.set(mode, "ui", ui);
	Reflect.set(mode, "isInitialized", true);
	const chat = Reflect.get(mode, "chatContainer");
	if (!(chat instanceof Container)) throw new TypeError("Expected the real transcript container");
	cleanups.push(() => {
		Reflect.apply(Reflect.get(mode, "clearStatusIndicator"), mode, []);
		chat.dispose();
		ui.stop();
	});
	const text = (container: Container) => container.render(120).map(stripVTControlCharacters).join("\n");
	const working = () => Reflect.get(mode, "activeStatusIndicator")?.kind === "working";
	const deliver = (event: AgentSessionEvent) => Reflect.apply(Reflect.get(mode, "handleEvent"), mode, [event]);

	await deliver({ type: "agent_start" } as AgentSessionEvent);
	await deliver({ type: "turn_start" } as AgentSessionEvent);
	expect(working()).toBe(true);

	await deliver({
		type: "turn_deadline_stop",
		deadline: { kind: "inactivity", limitMs: 3_600_000, elapsedMs: 5_043_630 },
	});
	expect(working()).toBe(false);
	expect(text(chat)).toContain(STOPPED);

	// The stopped run may still reach a turn boundary while it settles; it does not read as working again.
	await deliver({ type: "turn_start" } as AgentSessionEvent);
	expect(working()).toBe(false);

	await deliver({ type: "agent_start" } as AgentSessionEvent);
	await deliver({ type: "turn_start" } as AgentSessionEvent);
	expect(working()).toBe(true);
});
