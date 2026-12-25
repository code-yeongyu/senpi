import { afterEach, describe, expect, it } from "vitest";
import { deliverAnswer } from "../../../src/core/extensions/builtin/ask-user/tool.ts";
import type { ExtensionContext, QuestionResponse } from "../../../src/core/extensions/types.ts";
import { type ResumeFixture, resumeFixture, settle } from "./issue-3811-resume-support.ts";

const NOTICE = "the watched command finished";
const REPORTS = [
	"senpi-monitor:notification",
	"senpi-terminal:notification",
	"senpi-terminal:restore-digest",
	"senpi-codemode:notification",
] as const;

interface Sends {
	/** Resolves once every custom message sent so far, and every one it was decided again as, has been handled. */
	readonly handled: () => Promise<void>;
}

/** `pi.sendMessage` returns nothing for a plain message, so the test follows the session's own sends. */
function followSends(fixture: ResumeFixture): Sends {
	const { session } = fixture.h;
	const send = session.sendCustomMessage.bind(session);
	const running: Promise<void>[] = [];
	session.sendCustomMessage = (...args: Parameters<typeof send>) => {
		const sent = send(...args);
		running.push(sent);
		return sent;
	};
	return {
		handled: async () => {
			for (let sent = running.shift(); sent !== undefined; sent = running.shift()) await sent;
		},
	};
}

function sendWake(fixture: ResumeFixture, customType: string): void {
	fixture
		.api()
		.sendMessage({ customType, content: NOTICE, display: false }, { triggerTurn: true, deliverAs: "steer" });
}

/** Runs one turn and calls `onSettled` from its first `agent_settled` handler. */
async function runTurn(fixture: ResumeFixture, onSettled: (ctx: ExtensionContext) => void): Promise<void> {
	let armed = true;
	fixture.api().on("agent_settled", (_event, ctx) => {
		if (!armed) return;
		armed = false;
		onSettled(ctx);
	});
	const toolStarted = fixture.toolStarted();
	const running = fixture.h.session.prompt("start");
	await toolStarted;
	fixture.releaseTool();
	await running;
}

/** Holds the next session header write until `go` resolves, so a stop can land inside a send's admission. */
function holdNextHeaderWrite(fixture: ResumeFixture) {
	const manager = fixture.h.sessionManager;
	const persist = manager.persistHeaderNow.bind(manager);
	const reached = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	manager.persistHeaderNow = async () => {
		manager.persistHeaderNow = persist;
		reached.resolve();
		await go.promise;
		return persist();
	};
	return { reached: reached.promise, go: () => go.resolve() };
}

function requestCount(fixture: ResumeFixture): number {
	return fixture.h.faux.state.callCount;
}

function copiesInLastRequest(fixture: ResumeFixture, text = NOTICE): number {
	return JSON.stringify(fixture.h.faux.getCallLog().at(-1)?.context.messages).split(text).length - 1;
}

async function copiesInNextRequest(fixture: ResumeFixture, text = NOTICE): Promise<number> {
	await fixture.h.session.prompt("next");
	await settle(fixture);
	return copiesInLastRequest(fixture, text);
}

describe("a wake notice that meets a person's stop", () => {
	const fixtures: ResumeFixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) {
			await fixture.h.session.abort();
			fixture.h.cleanup();
		}
	});
	const setup = async () => {
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		return { fixture, sends: followSends(fixture) };
	};

	it.each(
		REPORTS.flatMap((customType) => [
			{ customType, halt: "abort", order: "after" } as const,
			{ customType, halt: "abort", order: "before" } as const,
			{ customType, halt: "stop", order: "after" } as const,
		]),
	)("keeps $customType when $halt() comes $order the send in agent_settled", async ({ customType, halt, order }) => {
		const { fixture, sends } = await setup();
		let halted: Promise<unknown> | undefined;
		await runTurn(fixture, () => {
			if (order === "before") halted = fixture.h.session[halt]();
			sendWake(fixture, customType);
			if (order === "after") halted = fixture.h.session[halt]();
		});
		await halted;
		await sends.handled();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(2);
		expect(await copiesInNextRequest(fixture)).toBe(1);
		expect(requestCount(fixture)).toBe(3);
		expect(fixture.h.session.workObligations.activeCount).toBe(0);
	});

	it("gives one kept through a Stop to the turn that Resume starts", async () => {
		const { fixture, sends } = await setup();
		let halted: Promise<unknown> | undefined;
		await runTurn(fixture, () => {
			sendWake(fixture, REPORTS[0]);
			halted = fixture.h.session.stop();
		});
		await halted;
		await sends.handled();
		await settle(fixture);

		await fixture.h.session.resumeSession();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(3);
		expect(copiesInLastRequest(fixture)).toBe(1);
	});

	it("keeps one an abort overtakes while its admission writes the session header", async () => {
		const { fixture, sends } = await setup();
		await runTurn(fixture, () => {});
		await settle(fixture);
		const write = holdNextHeaderWrite(fixture);
		sendWake(fixture, REPORTS[0]);
		await write.reached;

		await fixture.h.session.abort();
		write.go();
		await sends.handled();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(2);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it("keeps one an abort of the running turn overtakes", async () => {
		const { fixture, sends } = await setup();
		const toolStarted = fixture.toolStarted();
		const running = fixture.h.session.prompt("start");
		await toolStarted;
		const write = holdNextHeaderWrite(fixture);
		sendWake(fixture, REPORTS[0]);
		await write.reached;

		const aborted = fixture.h.session.abort();
		write.go();
		fixture.releaseTool();
		await Promise.all([running, aborted]);
		await sends.handled();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(1);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it("starts no turn for one sent while the aborted turn still unwinds", async () => {
		const { fixture, sends } = await setup();
		const toolStarted = fixture.toolStarted();
		const running = fixture.h.session.prompt("start");
		await toolStarted;

		const aborted = fixture.h.session.abort();
		sendWake(fixture, REPORTS[0]);
		fixture.releaseTool();
		await Promise.all([running, aborted]);
		await sends.handled();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(1);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	const OUTCOMES: readonly QuestionResponse[] = [
		{ status: "comment-submitted", answers: {}, unanswered: [], comment: "use the blue one" },
		{ status: "cancelled", cancelOrigin: "user", answers: { q1: { selected: ["A"] } }, unanswered: ["q2"] },
		{ status: "timed_out", answers: {}, unanswered: ["q1"] },
	];
	it.each(
		OUTCOMES.flatMap((response) => [
			{ response, status: response.status, halt: "abort" } as const,
			{ response, status: response.status, halt: "stop" } as const,
		]),
	)("keeps a $status question's outcome when $halt() lands in agent_settled", async ({ response, halt }) => {
		const { fixture } = await setup();
		let halted: Promise<unknown> | undefined;
		await runTurn(fixture, (ctx) => {
			deliverAnswer(
				fixture.api(),
				ctx,
				{ requestId: "q-1", questions: [], waitForAnswer: false, timeoutMs: 1_000 },
				response,
				"claude",
			);
			halted = fixture.h.session[halt]();
		});
		await halted;
		await settle(fixture);

		expect(requestCount(fixture)).toBe(2);
		fixture.h.session.clearQueue();
		expect(await copiesInNextRequest(fixture, "[Answer to question q-1]")).toBe(1);
		expect(requestCount(fixture)).toBe(3);
	});

	it("keeps two answers in the order they were given", async () => {
		const { fixture } = await setup();
		let halted: Promise<unknown> | undefined;
		await runTurn(fixture, (ctx) => {
			for (const requestId of ["q-1", "q-2"])
				deliverAnswer(
					fixture.api(),
					ctx,
					{ requestId, questions: [], waitForAnswer: false, timeoutMs: 1_000 },
					{ status: "comment-submitted", answers: {}, unanswered: [], comment: "yes" },
					"claude",
				);
			halted = fixture.h.session.abort();
		});
		await halted;
		await settle(fixture);

		const { messages } = await fixture.h.sessionManager.buildSessionContext();
		expect(JSON.stringify(messages).match(/Answer to question q-\d/g)).toEqual([
			"Answer to question q-1",
			"Answer to question q-2",
		]);
	});

	it("still drops an extension's own user message, which asks for a turn", async () => {
		const { fixture } = await setup();
		let halted: Promise<unknown> | undefined;
		await runTurn(fixture, () => {
			fixture.api().sendUserMessage(NOTICE);
			halted = fixture.h.session.abort();
		});
		await halted;
		await settle(fixture);

		expect(requestCount(fixture)).toBe(2);
		expect(await copiesInNextRequest(fixture)).toBe(0);
	});

	it("still starts one turn for a notice when nobody stops the session", async () => {
		const { fixture, sends } = await setup();
		await runTurn(fixture, () => sendWake(fixture, REPORTS[0]));
		await sends.handled();
		await settle(fixture);

		expect(requestCount(fixture)).toBe(3);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it.each(["goal-continuation", "senpi.context-reduction.resume", "ttsr-injection"])(
		"still drops %s, which only asks the stopped run to go on",
		async (customType) => {
			const { fixture, sends } = await setup();
			let halted: Promise<unknown> | undefined;
			await runTurn(fixture, () => {
				sendWake(fixture, customType);
				halted = fixture.h.session.abort();
			});
			await halted;
			await sends.handled();
			await settle(fixture);

			expect(requestCount(fixture)).toBe(2);
			expect(await copiesInNextRequest(fixture)).toBe(0);
		},
	);
});
