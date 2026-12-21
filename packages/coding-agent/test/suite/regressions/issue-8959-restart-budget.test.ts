// senpi#8959: a resume directive can be persisted before the continuation does any work.
import { afterEach, expect, it } from "vitest";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";
import {
	answer,
	cleanupKilledMidRun,
	engineStarted,
	killedMidRun,
	reopenContinued,
} from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

afterEach(cleanupKilledMidRun);

function interrupted(saved: SessionManager): void {
	saved.appendCustomMessageEntry(STOP_RESUME_CUSTOM_TYPE, "resume", false, { resumeCause: "interrupted" });
}

function cutWithoutWork(saved: SessionManager): void {
	interrupted(saved);
	saved.appendMessage({ ...answer(""), content: [], stopReason: "aborted" });
	interrupted(saved);
	saved.appendMessage({
		role: "toolResult",
		toolCallId: "cut",
		toolName: "read",
		content: [{ type: "text", text: "interrupted" }],
		details: { interrupted: true },
		isError: true,
		timestamp: 2,
	});
}

it("continues once after two empty attempts and a single productive continuation", async () => {
	const { base, file } = await killedMidRun((saved) => {
		engineStarted(saved);
		cutWithoutWork(saved);
		interrupted(saved);
		saved.appendMessage(answer("first step"));
		saved.appendMessage(answer("second step"));
	});
	const { h, turn } = await reopenContinued(base, file);
	expect(h.session.holds).toEqual([]);
	await within(turn, 10_000, "the first productive continuation after interrupted attempts");
	expect(h.faux.state.callCount).toBe(1);
	expect(h.session.paused).toBe(false);
});

it("does not charge an earlier empty directive for work done by a later engine turn", async () => {
	const { base, file } = await killedMidRun((saved) => {
		engineStarted(saved);
		interrupted(saved);
		engineStarted(saved);
		saved.appendMessage(answer("another engine turn"));
		interrupted(saved);
		saved.appendMessage(answer("first continuation"));
		interrupted(saved);
	});
	const { h, turn } = await reopenContinued(base, file);
	expect(h.session.holds).toEqual([]);
	await within(turn, 10_000, "the continuation after a separate engine turn");
	expect(h.faux.state.callCount).toBe(1);
});

it("still stops after three productive continuations even with empty attempts between them", async () => {
	const { base, file } = await killedMidRun((saved) => {
		engineStarted(saved);
		for (let i = 0; i < 3; i++) {
			interrupted(saved);
			interrupted(saved);
			saved.appendMessage(answer("work done"));
		}
	});
	const { h } = await reopenContinued(base, file);
	await h.session.waitForIdle();
	expect(h.faux.state.callCount).toBe(0);
	expect(h.session.holds).toMatchObject([{ key: "interrupted-run", data: { reason: "repeated_restart_limit" } }]);
});

it("holds a fresh crash without progress but accepts an explicit Resume and consumes pending notices once", async () => {
	const { base, file } = await killedMidRun(
		(saved) => {
			engineStarted(saved);
			for (let i = 0; i < 3; i++) interrupted(saved);
		},
		{ cutTool: false },
	);
	const { h } = await reopenContinued(base, file);
	await h.session.waitForIdle();
	expect(h.session.holds).toMatchObject([
		{ key: "interrupted-run", data: { reason: "repeated_restart_no_progress" } },
	]);
	for (let i = 0; i < 3; i++) {
		await h.session.sendCustomMessage(
			{ customType: "senpi-monitor:event", content: `monitor ${i}`, display: false },
			{ triggerTurn: true },
		);
	}
	expect(h.faux.state.callCount).toBe(0);
	expect(h.session.pausedNoticeCount).toBe(3);
	const { answer: receipt, settled } = await h.session.beginResume({ message: "continue my request" });
	await settled;
	expect(receipt).toMatchObject({ resumed: true, turnStarted: true, deliveredNotices: 3, deliveredHeldInputs: 1 });
	expect(h.faux.state.callCount).toBe(1);
	expect(h.session.holds).toEqual([]);
	expect(h.session.pausedNoticeCount).toBe(0);
});
