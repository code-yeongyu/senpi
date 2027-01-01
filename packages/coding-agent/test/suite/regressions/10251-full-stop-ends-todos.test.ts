// senpi#10251. A full stop ends what the session had planned: nothing starts it again, now or after a reopen.
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import { TERMINAL_MONITOR_ENDED_EVENT } from "../../../src/core/extensions/builtin/monitor-state-event.ts";
import stopExtension from "../../../src/core/extensions/builtin/stop/index.ts";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { MonitorNotifier } from "../../../src/core/extensions/builtin/terminal/monitor-notify.ts";
import { resolveTerminalSettings } from "../../../src/core/extensions/builtin/terminal/settings.ts";
import { TODO_STATE_ENTRY_TYPE } from "../../../src/core/extensions/builtin/todotools/state.ts";
import todotoolsExtension, {
	getLatestPhasesFromBranchEntries,
} from "../../../src/core/extensions/builtin/todotools/index.ts";
import type { ExtensionContext } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { FULL_STOP_ENTRY } from "../../../src/core/stop-resume-directive.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

const harnesses: Harness[] = [];
const watchEnded = { current: Promise.withResolvers<void>() };
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function open(sibling?: Harness, settings: HarnessOptions["settings"] = {}) {
	const file = sibling?.sessionManager.getSessionFile();
	const h = await createHarness({
		persistSession: true,
		settings,
		fileSettings: true,
		extensionFactories: [
			{ factory: todotoolsExtension, path: "<builtin:todowrite>" },
			{ factory: registerTerminalExtension, path: "<builtin:terminal>" },
			{ factory: goalExtension, path: "<builtin:goal>" },
			{ factory: stopExtension, path: "<builtin:stop>" },
			{
				factory: (pi) => void pi.events?.on(TERMINAL_MONITOR_ENDED_EVENT, () => watchEnded.current.resolve()),
				path: "<test:watch-end>",
			},
		],
		...(sibling && file
			? {
					siblingOf: sibling,
					sessionManager: SessionManager.open(file),
					cwd: sibling.tempDir,
					restoreSessionContext: true,
				}
			: {}),
	});
	harnesses.push(h);
	const ui = createTestUiContext();
	const setWidget = vi.spyOn(ui, "setWidget");
	await h.session.bindExtensions({ uiContext: ui, mode: "rpc" });
	return { h, setWidget };
}

const todo = (args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage([fauxToolCall("todo", args)], { stopReason: "toolUse" });
const plan = todo({ op: "init", list: [{ phase: "Work", items: ["first task", "second task", "third task"] }] });
const requests = (h: Harness) =>
	h.faux.getCallLog().map((call) => call.context.messages.map(getMessageText).join("\n"));
const statuses = async (h: Harness) =>
	getLatestPhasesFromBranchEntries(await h.sessionManager.getBranch())
		.flatMap((phase) => phase.tasks)
		.map((task) => task.status);

/** An answer that runs until it is stopped. */
function runningAnswer() {
	const reached = Promise.withResolvers<void>();
	const step: FauxResponseStep = async (_context, options) => {
		reached.resolve();
		await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
		return fauxAssistantMessage("", { stopReason: "aborted" });
	};
	return { step, reached: reached.promise };
}

/** Three planned tasks, one of them done, and the turn is stopped while the second is running. */
async function stoppedInTheMiddle(beforeStop?: (h: Harness) => Promise<unknown>) {
	const opened = await open();
	const { h } = opened;
	const answer = runningAnswer();
	h.setResponses([plan, todo({ op: "done", task: "first task" }), answer.step]);
	const run = h.session.prompt("do the work");
	await answer.reached;
	await beforeStop?.(h);
	await h.session.stop();
	await run;
	return opened;
}

const fullStop = (h: Harness) => h.getExtensionRunner().emitSessionStop("user");

it("closes the open tasks, names them, and hides the list", async () => {
	const { h, setWidget } = await stoppedInTheMiddle();
	const report = await fullStop(h);
	expect(report.owners.flatMap((owner) => owner.stopped)).toEqual([
		{ kind: "todo", id: "second task", label: "second task" },
		{ kind: "todo", id: "third task", label: "third task" },
	]);
	expect(await statuses(h)).toEqual(["completed", "abandoned", "abandoned"]);
	expect(setWidget.mock.calls.findLast(([name]) => name === "todo-sidebar")?.[1]).toBeUndefined();
	const again = await fullStop(h);
	expect(again.owners.flatMap((owner) => owner.stopped)).toEqual([]);
});

it.each([false, true])("starts none of it again after another question (reopened: %s)", async (reopened) => {
	let { h } = await stoppedInTheMiddle();
	await fullStop(h);
	if (reopened) {
		h.session.dispose();
		({ h } = await open(h));
	}
	const before = requests(h).length;
	h.setResponses([fauxAssistantMessage("15"), fauxAssistantMessage("it went on by itself")]);
	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();

	const sent = requests(h).slice(before);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain("for good");
	expect(sent[0]).not.toContain("continue the work");
	expect(h.session.messages.map(getMessageText).join("\n")).not.toContain("open todo work");

	// A new list is watched as before.
	h.setResponses([
		todo({ op: "init", list: [{ phase: "New", items: ["new task"] }] }),
		fauxAssistantMessage("that is all"),
		todo({ op: "done", task: "new task" }),
		fauxAssistantMessage("finished"),
	]);
	await h.session.prompt("now something new");
	await h.session.waitForIdle();
	expect(requests(h).at(-1)).toContain("open todo work");
	expect(requests(h).at(-1)).toContain("new task");
});

it("ends a watch and a command without waking the session about them", async () => {
	const { h } = await open(undefined, { terminal: { monitorCoalesceWindowMs: 1 } });
	await h.session.executeTool("monitor", { description: "a watch", command: "sleep 300" });
	await h.session.executeTool("bash", { command: "sleep 300", run_in_background: true });
	const report = await fullStop(h);
	expect(report.owners.flatMap((owner) => owner.stopped.map((item) => item.kind)).sort()).toEqual([
		"background_shell",
		"monitor",
	]);

	// A watch started after the stop wakes the session as before, and its notice is the first to do so.
	const woken = Promise.withResolvers<void>();
	h.setResponses([
		() => {
			woken.resolve();
			return fauxAssistantMessage("seen");
		},
	]);
	await h.session.executeTool("monitor", { description: "a later watch", command: "exit 3" });
	await woken.promise;
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(1);
	expect(requests(h)[0]).toContain("a later watch");
	expect(requests(h)[0]).not.toContain("killed");
});

it("holds as well when it comes before the running answer is cut", async () => {
	const { h } = await stoppedInTheMiddle((running) => fullStop(running));
	const before = requests(h).length;
	h.setResponses([fauxAssistantMessage("15"), fauxAssistantMessage("it went on by itself")]);
	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();
	const sent = requests(h).slice(before);
	expect(sent).toHaveLength(1);
	expect(sent[0]).toContain("for good");
});

it("wakes nobody while a program is slow to end", async () => {
	const { h } = await open();
	await h.session.executeTool("monitor", { description: "a file watch", path: join(h.tempDir, "later.txt") });
	await h.session.executeTool("bash", { command: "sleep 300", run_in_background: true });
	const teardown = TerminalManager.prototype.teardown;
	vi.spyOn(TerminalManager.prototype, "teardown").mockImplementationOnce(async function (
		this: TerminalManager,
		options,
	) {
		// Longer than the window in which a watch's notices are gathered (2 s).
		await vi.advanceTimersByTimeAsync(2_500);
		vi.useRealTimers();
		return teardown.call(this, options);
	});
	h.setResponses([fauxAssistantMessage("it went on by itself")]);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const report = await fullStop(h);
	await h.session.waitForIdle();
	expect(report.owners.flatMap((owner) => owner.stopped)).toHaveLength(2);
	expect(requests(h)).toEqual([]);
});

it("stops everything when the stop itself can't be saved", async () => {
	const { h } = await stoppedInTheMiddle();
	const append = h.sessionManager.appendCustomEntry;
	vi.spyOn(h.sessionManager, "appendCustomEntry").mockImplementation(function (this: SessionManager, type, ...rest) {
		if (type === FULL_STOP_ENTRY) throw new Error("no space left on device");
		return append.call(this, type, ...rest);
	});
	const report = await fullStop(h);
	expect(report.owners.flatMap((owner) => owner.stopped)).toHaveLength(2);
	h.setResponses([fauxAssistantMessage("15")]);
	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();
	expect(requests(h).at(-1)).toContain("for good");
});

it("passes on, without waking, that programs of a stopped watch may still run", async () => {
	const { h } = await open();
	const create = TerminalManager.prototype.create;
	vi.spyOn(TerminalManager.prototype, "create").mockImplementationOnce(async function (
		this: TerminalManager,
		...args
	) {
		const created = await create.apply(this, args);
		vi.spyOn(created.runtime.session, "programsMayRemain", "get").mockReturnValue("the lookup failed");
		return created;
	});
	await h.session.executeTool("monitor", { description: "a stubborn watch", command: "sleep 300" });
	await h.session.executeTool("monitor", { description: "a tidy watch", command: "sleep 300" });
	await fullStop(h);
	h.setResponses([fauxAssistantMessage("15"), fauxAssistantMessage("it went on by itself")]);
	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(1);
	expect(requests(h)[0]).toContain("a stubborn watch");
	expect(requests(h)[0]).toContain("the lookup failed");
	expect(requests(h)[0]).not.toContain("a tidy watch");
});

it("closes the tasks with the next stop when they could not be saved the first time", async () => {
	const { h } = await stoppedInTheMiddle();
	const append = h.sessionManager.appendCustomEntry;
	const refusing = vi.spyOn(h.sessionManager, "appendCustomEntry");
	refusing.mockImplementation(function (this: SessionManager, type, ...rest) {
		if (type === TODO_STATE_ENTRY_TYPE) throw new Error("no space left on device");
		return append.call(this, type, ...rest);
	});
	const first = await fullStop(h);
	expect(first.owners.flatMap((owner) => owner.failed.map((item) => item.reason)).join()).toContain("no space left");
	refusing.mockRestore();
	const second = await fullStop(h);
	expect(second.owners.flatMap((owner) => owner.stopped)).toHaveLength(2);
	expect(await statuses(h)).toEqual(["completed", "abandoned", "abandoned"]);
});

it("ends the work even if what a watch said before can't be passed on", async () => {
	const settings = resolveTerminalSettings(undefined).monitor;
	const notifier = new MonitorNotifier({
		getMode: () => "wake",
		getContext: () => ({ mode: "tui", model: {} }) as ExtensionContext,
		getSettings: () => settings,
		sendMessage: () => {
			throw new Error("no room");
		},
	});
	notifier.notifyEvent({ type: "line", id: "bash_1", description: "a watch", line: "it broke" });
	const failures: string[] = [];
	expect(
		await notifier.duringFullStop(
			async () => "ended",
			(error) => failures.push(String(error)),
		),
	).toBe("ended");
	expect(failures).toEqual(["Error: no room"]);
});

it("keeps the tasks closed when the model updates the list and stops in one message", async () => {
	const { h } = await open();
	h.setResponses([
		plan,
		fauxAssistantMessage(
			[fauxToolCall("todo", { op: "done", task: "first task" }), fauxToolCall("stop_session", {})],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("Stopped."),
		fauxAssistantMessage("it went on by itself"),
	]);
	await h.session.prompt("do the first task, then stop");
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(3);
	expect(await statuses(h)).toEqual(["completed", "abandoned", "abandoned"]);
});

it("is over once a run has started: a later plain Stop is a pause again", async () => {
	const { h } = await stoppedInTheMiddle();
	await fullStop(h);
	const answer = runningAnswer();
	h.setResponses([answer.step, fauxAssistantMessage("going on")]);
	const resumed = h.session.resumeSession();
	await answer.reached;
	await h.session.stop();
	await resumed;
	await h.session.prompt("also do this");
	await h.session.waitForIdle();
	expect(requests(h).at(-1)).toContain("continue the work");
	expect(requests(h).at(-1)).not.toContain("for good");
});

it("passes on what a watch said before the stop, with the next message", async () => {
	watchEnded.current = Promise.withResolvers<void>();
	const { h } = await open();
	await h.session.executeTool("monitor", { description: "the nightly check", command: "echo it broke; exit 3" });
	await watchEnded.current.promise;
	await fullStop(h);
	h.setResponses([fauxAssistantMessage("15"), fauxAssistantMessage("it went on by itself")]);
	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(1);
	expect(requests(h)[0]).toContain("it broke");
});

it("leaves the tasks open after a plain Stop, so that a Resume goes on with them", async () => {
	const { h } = await stoppedInTheMiddle();
	expect(await statuses(h)).toEqual(["completed", "in_progress", "pending"]);
	h.setResponses([
		todo({ op: "done", task: "second task" }),
		todo({ op: "done", task: "third task" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.resumeSession();
	await h.session.waitForIdle();
	expect(requests(h).at(-1)).toContain("continue the work");
	expect(await statuses(h)).toEqual(["completed", "completed", "completed"]);
});
