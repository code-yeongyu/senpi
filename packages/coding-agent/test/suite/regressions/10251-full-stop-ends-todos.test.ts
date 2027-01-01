// senpi#10251. A full stop ends what the session had planned: nothing starts it again, now or after a reopen.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import stopExtension from "../../../src/core/extensions/builtin/stop/index.ts";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import todotoolsExtension, {
	getLatestPhasesFromBranchEntries,
} from "../../../src/core/extensions/builtin/todotools/index.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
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

/** Three planned tasks, one of them done, and the turn is stopped while the second is running. */
async function stoppedInTheMiddle(beforeStop?: (h: Harness) => Promise<unknown>) {
	const opened = await open();
	const { h } = opened;
	const reached = Promise.withResolvers<void>();
	h.setResponses([
		plan,
		todo({ op: "done", task: "first task" }),
		async (_context, options) => {
			reached.resolve();
			await new Promise<void>((resolve) =>
				options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			return fauxAssistantMessage("", { stopReason: "aborted" });
		},
	]);
	const run = h.session.prompt("do the work");
	await reached.promise;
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
	h.setResponses([fauxAssistantMessage("15"), fauxAssistantMessage("it went on by itself")]);
	await h.session.executeTool("monitor", { description: "a watch", command: "sleep 300" });
	await h.session.executeTool("bash", { command: "sleep 300", run_in_background: true });
	const report = await fullStop(h);
	expect(report.owners.flatMap((owner) => owner.stopped.map((item) => item.kind)).sort()).toEqual([
		"background_shell",
		"monitor",
	]);
	// Timers of equal length fire in the order they were set, so a notice still waiting goes out before this one.
	await new Promise((resolve) => setTimeout(resolve, 1));
	await h.session.waitForIdle();
	expect(requests(h)).toEqual([]);

	await h.session.prompt("what is 7+8?");
	await h.session.waitForIdle();
	expect(requests(h)).toHaveLength(1);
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
