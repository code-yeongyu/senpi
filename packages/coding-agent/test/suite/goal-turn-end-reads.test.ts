import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import todotoolsExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import { createHarness, type Harness } from "./harness.ts";

// senpi#9607: each end of a run read the whole branch up to five times.
describe("the goal builtin's session reads at the end of a run", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("does not read the whole branch again for each run", async () => {
		// Given a session whose first run is over
		const harness = await createHarness({ persistSession: true, extensionFactories: [goalExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([1, 2, 3].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("first");
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When two more runs end
		await harness.session.prompt("second");
		await harness.session.prompt("third");

		// Then neither read the branch from its root
		expect(branchReads).not.toHaveBeenCalled();
	});

	it("reads the branch once more after the session moved through its tree and back", async () => {
		// Given a session whose facts are known, that moved to an earlier answer and back to the same leaf
		const harness = await createHarness({ persistSession: true, extensionFactories: [goalExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([1, 2, 3].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const leaf = harness.sessionManager.getLeafId();
		const earlier = (await harness.sessionManager.getBranch()).find(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		);
		if (leaf === null || earlier === undefined) throw new Error("two runs must leave a branch");
		await harness.session.navigateTree(earlier.id, { intent: "resume" });
		await harness.session.navigateTree(leaf, { intent: "resume" });
		expect(harness.sessionManager.getLeafId()).toBe(leaf);
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When the next run ends
		await harness.session.prompt("third");

		// Then the remembered facts were not trusted across the move
		expect(branchReads).toHaveBeenCalledTimes(1);
	});

	it("reads the branch once more after a reload", async () => {
		// Given a session whose facts are known
		const harness = await createHarness({ persistSession: true, extensionFactories: [goalExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([1, 2].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("first");
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When the session reloads and the next run ends
		await harness.session.reload();
		await harness.session.prompt("second");

		// Then the facts from before the reload were not trusted
		expect(branchReads).toHaveBeenCalledTimes(1);
	});

	it("still sees a todo list the run itself registered", async () => {
		// Given a session that already answered once, so its facts are known
		const harness = await createHarness({
			persistSession: true,
			extensionFactories: [todotoolsExtension, goalExtension],
			fileSettings: true,
			settings: { todo: { firstTurnPlan: "off" } },
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("hello"),
			fauxAssistantMessage([fauxToolCall("todo", { op: "init", items: ["Write the parser"] })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Parser plan is ready."),
			fauxAssistantMessage([fauxToolCall("todo", { op: "done", task: "Write the parser" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("The parser is written."),
		]);
		await harness.session.prompt("hi");

		// When a run registers an open task and stops
		await harness.session.prompt("build the parser");
		await harness.session.agent.waitForIdle();

		// Then the backstop asked for that task once, and the finished list owes nothing more
		const reminders = (await harness.sessionManager.getBranch()).filter(
			(entry) => entry.type === "custom_message" && entry.customType === "senpi.todo-owed",
		);
		expect(reminders).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});
});
