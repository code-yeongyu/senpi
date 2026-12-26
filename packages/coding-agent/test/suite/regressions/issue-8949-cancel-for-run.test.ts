import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

const owner = { parentSessionId: "parent", parentPauseSeq: 2, runRef: { kind: "task", id: "child" } } as const;
const cancel = { type: "cancel_for_run", ...owner };
const declare = { type: "set_client_info", capabilities: ["task_parent"] };

async function lastLifecycle(session: AgentSession) {
	const entry = (await session.sessionManager.getBranch()).findLast(
		(item) => item.type === "custom" && item.customType === "session-lifecycle",
	);
	return entry?.type === "custom" ? entry.data : undefined;
}

it("cancels the exact inherited hold after a restart without delivering a held wake or input", async () => {
	const fixture = await createIdentityHarness();
	try {
		await fixture.session.bindExtensions({ mode: "rpc" });
		fixture.harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("unexpected turn")]);
		await fixture.session.prompt("work");
		await fixture.session.waitForIdle();
		const parent = fixture.bind();
		await parent.send(declare);
		expect(await parent.send({ type: "pause_for_run", ...owner })).toMatchObject({
			success: true,
			data: { held: true },
		});
		await fixture.session.sendCustomMessage(
			{ customType: "senpi-monitor:event", content: "build finished", display: false },
			{ triggerTurn: true },
		);
		fixture.session.holdInput({ inputId: "pending", revision: 0, text: "use staging" });
		const child = await fixture.openSettled();
		await child.bindExtensions({ mode: "rpc" });
		const restored = fixture.bind();
		expect(child.paused).toBe(true);
		expect(await lastLifecycle(child)).toMatchObject({ state: "paused" });
		expect(await restored.send(cancel)).toMatchObject({
			success: false,
			error: expect.stringContaining("task_parent_required"),
		});
		await restored.send(declare);
		expect(await restored.send({ ...cancel, parentSessionId: "foreign" })).toMatchObject({
			success: false,
			error: expect.stringContaining("wrong_parent"),
		});
		for (const change of [
			{ parentPauseSeq: 1 },
			{ runRef: { ...owner.runRef, kind: "dag" } },
			{ runRef: { ...owner.runRef, id: "another" } },
		]) {
			expect(await restored.send({ ...cancel, ...change })).toMatchObject({
				success: true,
				data: { released: false, reason: "stale" },
			});
		}
		expect(child.paused).toBe(true);
		const starts: string[] = [];
		child.subscribe((event) => {
			if (event.type === "agent_start") starts.push(event.type);
		});
		expect(await restored.send(cancel)).toMatchObject({ success: true, data: { released: true } });
		expect(await lastLifecycle(child)).toMatchObject({ state: "done" });
		expect(await restored.send(cancel)).toMatchObject({
			success: true,
			data: { released: false, reason: "not_held" },
		});
		await child.waitForIdle();
		expect(starts).toEqual([]);
		expect(child.pausedNoticeCount).toBe(1);
		expect(child.pausedHeldInputCount).toBe(1);
		expect((await fixture.openSettled()).paused).toBe(false);
		expect(fixture.harness.faux.state.callCount).toBe(1);
	} finally {
		await fixture.cleanup();
	}
});

it("keeps a child's independent Stop after cancellation", async () => {
	const fixture = await createIdentityHarness();
	try {
		const child = fixture.session;
		await child.pauseForRun(owner);
		await child.stop();
		// A late request for an older run cannot retarget the latest pause.
		await child.pauseForRun({ ...owner, parentPauseSeq: 1, runRef: { kind: "task", id: "old" } });
		expect(await child.cancelForRun(owner)).toEqual({ released: true });
		expect(child.holds.map(({ kind }) => kind)).toEqual(["session_hold"]);
		expect(child.paused).toBe(true);
	} finally {
		await fixture.cleanup();
	}
});

it("records the end of a pause cancelled before the first turn", async () => {
	const fixture = await createIdentityHarness();
	try {
		const child = fixture.session;
		await child.sessionManager.persistHeaderNow();
		await child.bindExtensions({ mode: "rpc" });
		await child.pauseForRun(owner);
		expect(await lastLifecycle(child)).toMatchObject({ state: "paused" });
		expect(await child.cancelForRun(owner)).toEqual({ released: true });
		expect(await lastLifecycle(child)).toMatchObject({ state: "done", epoch: 0 });
	} finally {
		await fixture.cleanup();
	}
});
