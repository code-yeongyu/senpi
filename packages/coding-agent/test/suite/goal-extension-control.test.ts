// oh-my-openagent#17988: another extension reads the goal and pauses or resumes it through ctx.goal.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import { createGoal, readGoal, updateGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../src/core/extensions/builtin/goal/store-ref.ts";
import type { ExtensionContext, ExtensionGoalControl } from "../../src/core/extensions/types.ts";
import { createHarness, getUserTexts, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A session with the goal extension and a second one, whose `ctx.goal` the test uses. */
async function sessionWithGoalUser() {
	let used: ExtensionContext | undefined;
	const notices: string[] = [];
	const harness = await createHarness({
		persistSession: true,
		extensionFactories: [
			goalExtension,
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					used = ctx;
				});
			},
		],
	});
	harnesses.push(harness);
	const runner = harness.getExtensionRunner();
	const ui = runner.getUIContext();
	await harness.session.bindExtensions({ uiContext: { ...ui, notify: (text) => notices.push(text) } });
	const goal: ExtensionGoalControl | undefined = used?.goal;
	if (goal === undefined) throw new Error("the second extension got no ctx.goal");
	return { harness, goal, notices, ref: goalStoreRef(harness.sessionManager, harness.tempDir) };
}

describe("ctx.goal", () => {
	it("reads the goal, and null without one", async () => {
		const { goal, ref } = await sessionWithGoalUser();
		expect(await goal.read()).toBeNull();
		const created = await createGoal(ref, "Write the report", 5_000);

		expect(await goal.read()).toEqual({
			id: created.id,
			objective: "Write the report",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			tokenBudget: 5_000,
		});
	});

	it("pauses with a reason, and a resume goes on with the goal", async () => {
		const { harness, goal, notices, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");

		expect(await goal.setStatus("paused", { reason: "usage limit" })).toMatchObject({ status: "paused" });
		expect((await readGoal(ref))?.status).toBe("paused");
		expect(notices.at(-1)).toContain("(usage limit)");
		expect(harness.faux.state.callCount).toBe(0);

		const continued = new Promise<void>((resolve) => {
			harness.setResponses([
				() => {
					resolve();
					return fauxAssistantMessage("going on");
				},
			]);
		});
		expect(await goal.setStatus("active")).toMatchObject({ status: "active" });
		await continued;
		await goal.setStatus("paused");
		await harness.session.waitForSettledSessionWork();
		expect(getUserTexts(harness)).toEqual([]);
	});

	it("changes nothing when the goal already has the status", async () => {
		const { goal, notices, ref } = await sessionWithGoalUser();
		const created = await createGoal(ref, "Write the report");

		await goal.setStatus("active", { reason: "again" });

		expect(await readGoal(ref)).toEqual(created);
		expect(notices).toEqual([]);
	});

	it.each(["blocked", "complete"] as const)("does not revive a %s goal", async (status) => {
		const { goal, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");
		await updateGoal(ref, status === "blocked" ? { status, reason: "waiting for access" } : { status });

		await expect(goal.setStatus("active")).rejects.toThrow(`illegal goal transition: ${status} -> active`);
		await expect(goal.setStatus("paused")).rejects.toThrow(`illegal goal transition: ${status} -> paused`);
		expect((await readGoal(ref))?.status).toBe(status);
	});

	it("rejects without a goal, for any other status, and a resume against a person's stop", async () => {
		const { harness, goal, ref } = await sessionWithGoalUser();
		await expect(goal.setStatus("paused")).rejects.toThrow("no goal exists");
		await expect(goal.setStatus("complete" as never)).rejects.toThrow('must be "active" or "paused"');
		await createGoal(ref, "Write the report");
		await goal.setStatus("paused");

		await harness.session.stop();

		await expect(goal.setStatus("active")).rejects.toThrow("the session is stopped");
		expect((await readGoal(ref))?.status).toBe("paused");
	});

	it("does not resume a goal the person paused, also one an extension had paused before (#10098)", async () => {
		const { harness, goal, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");
		const refused = "only a person ends a person's pause";

		await harness.session.prompt("/goal pause");
		await expect(goal.setStatus("active")).rejects.toThrow(refused);

		await updateGoal(ref, { status: "active" }, "user");
		await goal.setStatus("paused");
		await harness.session.prompt("/goal pause");
		await goal.setStatus("paused");
		await expect(goal.setStatus("active")).rejects.toThrow(refused);
		expect((await readGoal(ref))?.status).toBe("paused");
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("leaves no error behind when the session closes right after a resume", async () => {
		const { harness, goal, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");
		await goal.setStatus("paused");
		const unhandled: unknown[] = [];
		const note = (reason: unknown) => unhandled.push(reason);
		const before = process.listeners("unhandledRejection");
		process.removeAllListeners("unhandledRejection");
		process.on("unhandledRejection", note);
		try {
			await goal.setStatus("active");
			harness.cleanup();
			// The continuation takes the goal's lock once at most; after twenty turns at the same lock it has met the end.
			for (let turn = 1; turn <= 20; turn++) await updateGoal(ref, { tokenBudget: 1_000 + turn }, "user");
			await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", note);
			for (const listener of before) process.on("unhandledRejection", listener);
		}
	});

	it("keeps an extension's pause its own while the person changes something else (#10098)", async () => {
		const { goal, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");
		await goal.setStatus("paused");
		await updateGoal(ref, { tokenBudget: 2_000 }, "user");

		expect(await goal.setStatus("active")).toMatchObject({ status: "active", tokenBudget: 2_000 });
		expect(await readGoal(ref)).not.toHaveProperty("pausedBy");
	});

	it("loses no engine update that happens at the same time", async () => {
		const { goal, ref } = await sessionWithGoalUser();
		await createGoal(ref, "Write the report");
		await goal.setStatus("paused");

		for (let round = 1; round <= 20; round++) {
			const status = round % 2 === 1 ? "active" : "paused";
			await Promise.all([updateGoal(ref, { tokenBudget: 1_000 + round }, "user"), goal.setStatus(status)]);

			expect(await readGoal(ref)).toMatchObject({ status, tokenBudget: 1_000 + round });
		}
	});
});
