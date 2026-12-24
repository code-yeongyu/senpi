import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRST_TURN_CUSTOM_TYPE } from "../../src/core/extensions/builtin/todotools/first-turn.ts";
import todotoolsExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import { createHarness, type Harness } from "./harness.ts";

// senpi#9626: every prompt read the whole branch to look for an earlier request.
describe("the todo builtin's session reads before a run", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("does not read the whole branch again for each prompt", async () => {
		// Given a session whose first request is over
		const harness = await createHarness({ persistSession: true, extensionFactories: [todotoolsExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([1, 2, 3].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("write the first file");
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When two more requests start
		await harness.session.prompt("write the second file");
		await harness.session.prompt("write the third file");

		// Then neither read the branch from its root
		expect(branchReads).not.toHaveBeenCalled();
	});

	it("reads the branch once more after the session moved through its tree and back", async () => {
		// Given a session that moved to an earlier answer and back to the same leaf
		const harness = await createHarness({ persistSession: true, extensionFactories: [todotoolsExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([1, 2, 3].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("write the first file");
		await harness.session.prompt("write the second file");
		const leaf = harness.sessionManager.getLeafId();
		const earlier = (await harness.sessionManager.getBranch()).find(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		);
		if (leaf === null || earlier === undefined) throw new Error("two runs must leave a branch");
		await harness.session.navigateTree(earlier.id, { intent: "resume" });
		await harness.session.navigateTree(leaf, { intent: "resume" });
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When the next request starts
		await harness.session.prompt("write the third file");

		// Then the remembered answer was not trusted across the move
		expect(branchReads).toHaveBeenCalledTimes(1);
	});

	it("still knows of the first request after turns that hold no request", async () => {
		// Given a request, then two turns an extension started
		const harness = await createHarness({ persistSession: true, extensionFactories: [todotoolsExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([1, 2, 3, 4].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("write the first file");
		for (const content of ["check the build", "check the tests"]) {
			await harness.session.sendCustomMessage(
				{ customType: "test:turn", content, display: false },
				{ triggerTurn: true },
			);
		}

		// When the user sends another request
		await harness.session.prompt("write the second file");

		// Then the first-turn reminder was sent only once
		const reminders = (await harness.sessionManager.getBranch()).filter(
			(entry) => entry.type === "custom_message" && entry.customType === FIRST_TURN_CUSTOM_TYPE,
		);
		expect(reminders).toHaveLength(1);
	});
});
