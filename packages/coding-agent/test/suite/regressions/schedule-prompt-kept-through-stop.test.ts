import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createScheduleExtension } from "../../../src/core/extensions/builtin/schedule/index.ts";
import type { LiveTimerPort } from "../../../src/core/extensions/builtin/schedule/live-delivery.ts";
import {
	createScheduledJob,
	listScheduledJobs,
	scheduleDir,
} from "../../../src/core/extensions/builtin/schedule/store.ts";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";
import { settlesWithin } from "./issue-3811-resume-support.ts";

const T0 = Date.parse("2026-10-23T08:00:00Z");
const MARKER = "check the release";

class FakeTimer implements LiveTimerPort {
	private fire: (() => Promise<void>) | undefined;
	arm(_delayMs: number, fire: () => Promise<void>): void {
		this.fire = fire;
	}
	cancel(): void {
		this.fire = undefined;
	}
	fireNow(): Promise<void> {
		const fire = this.fire;
		if (fire === undefined) throw new Error("no pass armed");
		this.fire = undefined;
		return fire();
	}
}

describe("a scheduled prompt that comes due while a turn settles", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	interface Scenario {
		readonly everyMs?: number;
		/** The event whose handler the job comes due in; `never` leaves it due and undelivered. */
		readonly dueIn?: "agent_end" | "agent_settled" | "never";
		/** Called in that handler once the job is claimed; the handler waits for it when `waits` is set. */
		readonly stop?: (harness: Harness) => Promise<unknown>;
		readonly waits?: boolean;
		readonly abortsRequest?: boolean;
		/** Runs once the turn has ended, before the delivery is awaited. */
		readonly beforeDelivered?: (harness: Harness) => Promise<unknown>;
	}

	/** Runs one turn whose end meets a due job and, in most cases, a person's stop. */
	async function settleWithDueJob(scenario: Scenario) {
		const { everyMs = null, dueIn = "agent_settled", stop, waits = false, abortsRequest = false } = scenario;
		let now = T0;
		const claimed = Promise.withResolvers<void>();
		const timer = new FakeTimer();
		const requests: string[] = [];
		const warnings: string[] = [];
		let pass: Promise<void> | undefined;
		let stopped: Promise<unknown> | undefined;
		let aborted: Promise<void> | undefined;
		let dir = "";
		const settleProbe = (pi: ExtensionAPI) => {
			let met = false;
			const meet = async () => {
				if (met) return;
				met = true;
				now = T0 + 60_000;
				if (dueIn !== "never") {
					pass = timer.fireNow();
					await claimed.promise;
				}
				stopped = stop?.(harness);
				if (waits) await stopped;
			};
			if (dueIn === "agent_end") pi.on("agent_end", meet);
			else pi.on("agent_settled", meet);
		};
		const harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				createScheduleExtension({
					now: () => {
						if (existsSync(join(dir, "firing")) && readdirSync(join(dir, "firing")).length > 0) claimed.resolve();
						return now;
					},
					timer: () => timer,
				}),
				settleProbe,
			],
		});
		harnesses.push(harness);
		dir = scheduleDir(join(harness.tempDir, "agent"));
		await createScheduledJob(
			dir,
			{
				sessionId: harness.sessionManager.getSessionId(),
				sessionFile: harness.sessionManager.getSessionFile() ?? null,
				cwd: harness.tempDir,
				prompt: MARKER,
				dueAt: T0 + 60_000,
				everyMs,
			},
			T0,
		);
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify: (message) => warnings.push(message) }),
		});
		harness.setResponses(
			Array.from({ length: 4 }, () => (context: { messages: unknown[] }) => {
				requests.push(JSON.stringify(context.messages));
				if (abortsRequest && requests.length === 1) {
					now = T0 + 60_000;
					aborted = harness.session.abort();
				}
				return fauxAssistantMessage("ok");
			}),
		);
		await harness.session.prompt("start");
		await scenario.beforeDelivered?.(harness);
		await Promise.all([pass, stopped, aborted]);
		await harness.session.waitForIdle();
		const fireAt = (ms: number) => {
			now = ms;
			return timer.fireNow();
		};
		return { harness, requests, dir, fireAt, warnings };
	}
	const copies = (text: string | undefined) => (text ?? "").split(MARKER).length - 1;

	it.each([
		{ kind: "one-shot", everyMs: undefined, halt: "abort" },
		{ kind: "one-shot", everyMs: undefined, halt: "stop" },
		{ kind: "recurring", everyMs: 3_600_000, halt: "abort" },
	] as const)("keeps a $kind prompt through $halt() and starts no turn for it", async ({ everyMs, halt }) => {
		const { harness, requests, dir } = await settleWithDueJob({ everyMs, stop: (h) => h.session[halt]() });

		expect(requests).toHaveLength(1);
		const { jobs } = await listScheduledJobs(dir);
		expect(jobs.map(({ state, job }) => [state, job.fireCount])).toEqual(
			everyMs === undefined ? [] : [["pending", 1]],
		);

		await harness.session.prompt("next");
		await harness.session.waitForIdle();
		expect(requests).toHaveLength(2);
		expect(copies(requests[1])).toBe(1);
	});

	it("still has the prompt when the session is opened again before the next turn", async () => {
		const { harness } = await settleWithDueJob({ stop: (h) => h.session.abort() });
		const file = harness.sessionManager.getSessionFile();
		if (file === undefined) throw new Error("session has no file");

		const reopened = SessionManager.open(file);

		expect(copies(JSON.stringify((await reopened.buildSessionContext()).messages))).toBe(1);
	});

	it("starts no turn for a prompt that comes due as a stopped turn ends", async () => {
		const { harness, requests } = await settleWithDueJob({ dueIn: "agent_end", abortsRequest: true });

		expect(requests).toHaveLength(1);
		await harness.session.prompt("next");
		await harness.session.waitForIdle();
		expect(requests).toHaveLength(2);
		expect(copies(requests[1])).toBe(1);
	});

	it("starts a turn again once the person has gone on after the stop", async () => {
		const { harness, requests, fireAt } = await settleWithDueJob({ dueIn: "never", stop: (h) => h.session.abort() });
		await harness.session.prompt("next");

		await fireAt(T0 + 60_000);
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(3);
		expect(copies(requests[2])).toBe(1);
	});

	it("starts a turn for an occurrence that comes due after the stop", async () => {
		const { harness, requests, fireAt } = await settleWithDueJob({
			everyMs: 3_600_000,
			stop: (h) => h.session.abort(),
		});

		await fireAt(T0 + 60_000 + 3_600_000);
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(copies(requests[1])).toBe(2);
	});

	it("puts a prompt back when the session shuts down before the turn settles", async () => {
		const errors: string[] = [];
		const { requests, dir } = await settleWithDueJob({
			stop: (h) => {
				h.getExtensionRunner().onError(({ error }) => errors.push(error));
				return emitSessionShutdownEvent(h.getExtensionRunner(), { type: "session_shutdown", reason: "quit" });
			},
			waits: true,
		});

		expect(errors).toEqual([]);
		expect(requests).toHaveLength(1);
		const { jobs } = await listScheduledJobs(dir);
		expect(jobs.map(({ state, job }) => [state, job.fireCount])).toEqual([["pending", 0]]);
	});

	it("does not hold a turn whose tool plans a schedule while the prompt is still being written", async () => {
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const { harness } = await settleWithDueJob({
			stop: (h) => {
				const manager = h.sessionManager;
				const persist = manager.persistHeaderNow.bind(manager);
				manager.persistHeaderNow = async () => {
					manager.persistHeaderNow = persist;
					reached.resolve();
					await go.promise;
					return persist();
				};
				return h.session.abort();
			},
			beforeDelivered: async (h) => {
				await reached.promise;
				h.setResponses([
					() => {
						go.resolve();
						return fauxAssistantMessage(
							fauxToolCall("schedule_prompt", { action: "create", prompt: "later", delaySeconds: 300 }),
							{ stopReason: "toolUse" },
						);
					},
					fauxAssistantMessage("ok"),
				]);
				await settlesWithin(h.session.prompt("next"), "the turn that plans a schedule");
			},
		});

		expect(copies(JSON.stringify(harness.session.messages))).toBe(1);
	});

	it("tells the user when the session file refuses the prompt", async () => {
		const { dir, warnings } = await settleWithDueJob({
			stop: (h) => {
				const manager = h.sessionManager;
				const append = manager.appendCustomMessageEntry.bind(manager);
				manager.appendCustomMessageEntry = (...args) => {
					if (JSON.stringify(args[1]).includes(MARKER)) throw new Error("disk full");
					return append(...args);
				};
				return h.session.abort();
			},
		});

		expect(warnings.filter((warning) => warning.includes("could not be delivered: disk full"))).toHaveLength(1);
		const { jobs } = await listScheduledJobs(dir);
		expect(jobs.map(({ state }) => state)).toEqual(["failed"]);
	});

	it("starts one turn with the prompt when nobody stops the session", async () => {
		const { requests } = await settleWithDueJob({});

		expect(requests).toHaveLength(2);
		expect(copies(requests[1])).toBe(1);
	});
});
