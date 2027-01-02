/**
 * A prompt that waits on an extension's handler holds the session's next turn (senpi#9479). An interrupt ends it at once,
 * a peer's delivery once the handler was reported as stalled. It never runs without its handler, also not later; only a
 * person's Stop keeps it, for the resume.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { AdmitExternalMessageInput } from "../../../src/core/extensions/session-control-types.ts";
import type { ExtensionAPI, InputEventResult } from "../../../src/core/extensions/types.ts";
import type { PromptTemplate } from "../../../src/core/prompt-templates.ts";
import { INPUT_SENDER } from "../../../src/core/client-message-identity.ts";
import { DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS } from "../../../src/core/settings-manager.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import { abortAndSettle } from "../../../src/modes/rpc/session-release-interrupt.ts";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";

type Stage = "input" | "before_agent_start";
const STAGES: Stage[] = ["input", "before_agent_start"];
/** `/greet` as a person types it. */
const GREETING: PromptTemplate = {
	name: "greet",
	description: "",
	content: "Good morning",
	filePath: "greet.md",
	sourceInfo: createSyntheticSourceInfo("greet.md", { source: "test" }),
};
const NO_OTHERS = { otherRequestsSettled: async () => {}, pendingPrompts: () => [] };

let harness: Harness;
let release: () => void;
let dispositions: string[];
let laterHandlerCalls: number;

beforeEach(() => {
	release = () => {};
	dispositions = [];
	laterHandlerCalls = 0;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
	release();
	vi.useRealTimers();
	harness?.cleanup();
});

function nextIdle(): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_idle") return;
			unsubscribe();
			resolve();
		});
	});
}

function sessionLog(of: Harness): Array<Record<string, unknown>> {
	const path = join(of.tempDir, "agent", "logs", "session.log");
	if (!existsSync(path)) return [];
	const lines = readFileSync(path, "utf-8").trim().split("\n");
	return lines.map((line): Record<string, unknown> => JSON.parse(line));
}

/** Every message the transcript holds, whoever sent it. */
async function transcript(): Promise<string[]> {
	return (await harness.sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "message"
			? [getMessageText(entry.message)]
			: entry.type === "custom_message"
				? [getMessageText(entry)]
				: [],
	);
}

/** Holds the first call of `stage`'s first handler, and starts `send`'s prompt into it. */
async function hold(stage: Stage, send: () => Promise<void> | void) {
	const entered = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	release = held.resolve;
	let calls = 0;
	const extension = (pi: ExtensionAPI) => {
		const first = async () => {
			if (++calls > 1) return;
			entered.resolve();
			await held.promise;
		};
		const second = () => {
			if (calls === 1) laterHandlerCalls++;
		};
		if (stage === "input") {
			pi.on("input", first);
			pi.on("input", second);
		} else {
			pi.on("before_agent_start", first);
			pi.on("before_agent_start", second);
		}
		pi.on("input_disposition", ({ disposition }) => void dispositions.push(disposition));
		// So that every prompt has an input event to report on.
		pi.on("input", () => undefined);
	};
	harness = await createHarness({
		persistSession: true,
		resourceLoader: {
			...createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([extension]) }),
			getPrompts: () => ({ prompts: [GREETING], diagnostics: [] }),
		},
	});
	harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
	const sent = Promise.resolve(send()).then(
		() => undefined,
		(error: unknown) => error,
	);
	await entered.promise;
	return { sent };
}

const deliver = (options: { whenIdle?: "start" | "queue"; deliverAs?: "followUp" | "notice" } = {}) =>
	harness.session.externalAdmission.admit({
		delivery_id: "peer-1",
		text: "from a peer",
		deliverAs: options.deliverAs ?? "followUp",
		...(options.whenIdle === undefined ? {} : { whenIdle: options.whenIdle }),
	});

describe.each(STAGES)("a prompt held in a %s handler", (stage) => {
	it.each(["at once", "after the stall was reported"])("ends with an interrupt %s, and never runs", async (when) => {
		const { sent } = await hold(stage, () => harness.session.prompt("held"));
		if (when !== "at once") vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS);
		await harness.session.abort({ goesOn: true });

		expect(await sent).toMatchObject({ name: "AbortError", message: expect.stringContaining("interrupted") });
		expect(harness.session.isSessionBusy).toBe(false);
		expect(harness.session.externalAdmission.gate().can_admit).toBe(true);
		expect(dispositions).toEqual(["rejected"]);
		expect(laterHandlerCalls).toBe(0);

		release();
		await harness.session.prompt("next");
		expect(await transcript()).toEqual(["next", "one"]);
	});

	it("runs what was typed behind it once after an interrupt", async () => {
		await hold(stage, () => harness.session.prompt("held"));
		await harness.session.prompt("typed", { streamingBehavior: "followUp" });
		const idle = nextIdle();
		await harness.session.abort({ goesOn: true });
		await idle;

		expect(getUserTexts(harness)).toEqual(["typed"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		release();
		await harness.session.prompt("next");
		expect(getUserTexts(harness)).toEqual(["typed", "next"]);
	});

	it("is kept by a Stop, with what was typed behind it, and runs once after a resume", async () => {
		const { sent } = await hold(stage, () => harness.session.prompt("/greet", { [INPUT_SENDER]: "terminal" }));
		await harness.session.prompt("typed", { streamingBehavior: "followUp" });
		await harness.session.stop();
		await harness.session.waitForSettledSessionWork();

		expect(await sent).toBeUndefined();
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(harness.session.pausedHeldInputCount).toBe(1);
		expect(harness.session.getQueuedInputs().map(({ text }) => text)).toEqual(["typed"]);

		release();
		await harness.session.resumeSession();
		await harness.session.waitForSettledSessionWork();
		// The resume's one message carries the kept input, as the model would have got it.
		const texts = await transcript();
		expect(texts.filter((text) => text.includes("Good morning"))).toEqual([
			expect.stringMatching(/^The user wrote while the run was paused:\nGood morning/),
		]);
		expect(texts.filter((text) => text.includes("/greet"))).toEqual([]);
		// senpi#7395: Stop can land either before or after template expansion.
		const entries = await harness.sessionManager.getEntries();
		expect(entries.find((e) => e.type === "custom_message" && e.customType === "session-resumed")).toMatchObject({
			inputAttribution: "user",
			inputText: "/greet",
		});
		expect(texts.filter((text) => text === "typed")).toHaveLength(1);
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});

	it("isn't put into the queue when an extension sent it", async () => {
		const { sent } = await hold(stage, () => harness.session.sendUserMessage("from the extension"));
		await harness.session.abort({ goesOn: true });
		expect(await sent).toMatchObject({ name: "AbortError" });
		expect(harness.session.getQueuedInputs()).toEqual([]);
		await harness.session.prompt("next");
		expect(await transcript()).toEqual(["next", "one"]);
	});

	it("ends for a peer's delivery once the stall was reported, and the delivery runs its own turn", async () => {
		const { sent } = await hold(stage, () => harness.session.sendUserMessage("from the extension"));
		vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS);
		const idle = nextIdle();
		expect(deliver({ whenIdle: "start" })).toMatchObject({ kind: "started" });
		await idle;

		expect(await sent).toMatchObject({ name: "AbortError" });
		expect(dispositions).toContain("rejected");
		release();
		await harness.session.waitForSettledSessionWork();
		expect(await transcript()).toEqual(["from a peer", "one"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
	});

	it.each([
		["the handler is only slow", 1, { whenIdle: "start" }],
		["the delivery only queues", 0, { whenIdle: "queue" }],
		["the delivery is a notice", 0, { deliverAs: "notice" }],
	] as const)("stays for a peer's delivery when %s", async (_why, early, options) => {
		const { sent } = await hold(stage, () => harness.session.prompt("held"));
		vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS - early);
		deliver(options);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);

		release();
		expect(await sent).toBeUndefined();
		expect(getUserTexts(harness)).toContain("held");
		expect(dispositions[0]).toBe("started");
	});
});

describe("a prompt that a Stop kept before its input handlers were done", () => {
	const RELEASES = [
		["a resume", async () => void (await harness.session.resumeSession())],
		["the next message", () => harness.session.prompt("next")],
	] as const;
	let verdicts: (() => Promise<InputEventResult> | InputEventResult)[];

	const neverAfter = (reached: PromiseWithResolvers<void>): Promise<never> => {
		reached.resolve();
		return new Promise(() => {});
	};

	/** The first call of the handler never answers; every later one takes the next of `answers`. */
	async function stopped(...answers: typeof verdicts): Promise<void> {
		const entered = Promise.withResolvers<void>();
		verdicts = [() => neverAfter(entered), ...answers];
		const extension = (pi: ExtensionAPI) => {
			pi.on("input", ({ text }) => (text.startsWith("secret") ? verdicts.shift()?.() : undefined));
		};
		harness = await createHarness({ persistSession: true, extensionFactories: [extension] });
		harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
		const sent = harness.session.prompt("secret", { [INPUT_SENDER]: "terminal" });
		await entered.promise;
		await harness.session.stop();
		await sent;
		expect(harness.session.pausedHeldInputCount).toBe(1);
	}

	/** What the model was sent. */
	const requests = () => JSON.stringify(harness.faux.getCallLog().map(({ context }) => context.messages));

	it.each(RELEASES)("isn't sent with %s when a handler takes it", async (_name, goOn) => {
		await stopped(() => ({ action: "handled" }));
		await goOn();
		await harness.session.waitForSettledSessionWork();

		expect(verdicts).toEqual([]);
		expect(harness.faux.getCallLog()).toHaveLength(1);
		expect(requests()).not.toContain("secret");
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});

	it.each(RELEASES)("goes with %s as a handler changed it", async (_name, goOn) => {
		await stopped(() => ({ action: "transform", text: "public" }));
		await goOn();
		await harness.session.waitForSettledSessionWork();

		expect(verdicts).toEqual([]);
		expect(requests()).toContain("public");
		expect(requests()).not.toContain("secret");
		// senpi#7395: each release path records the original on the delivered entry only.
		const entries = await harness.sessionManager.getEntries();
		expect(
			entries.find((e) => e.type === "custom_message" && JSON.stringify(e.content).includes("public")),
		).toMatchObject({ inputAttribution: "user", inputText: "secret" });
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});

	it.each(RELEASES)("stays kept when a Stop comes again before %s has its verdict", async (_name, goOn) => {
		const again = Promise.withResolvers<void>();
		await stopped(
			() => neverAfter(again),
			() => ({ action: "transform", text: "public" }),
		);
		const going = goOn();
		await again.promise;
		await harness.session.stop();
		await going;
		await harness.session.waitForSettledSessionWork();
		expect(harness.faux.getCallLog()).toEqual([]);

		await harness.session.resumeSession();
		await harness.session.waitForSettledSessionWork();
		expect(requests().match(/public/g)).toHaveLength(1);
		expect(requests()).not.toContain("secret");
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});

	it("stays kept when a peer's delivery ends its handler, and the message that waited for it runs", async () => {
		const again = Promise.withResolvers<void>();
		await stopped(() => neverAfter(again));
		const going = harness.session.prompt("next");
		await again.promise;
		vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS);
		// "next" is on its way, so the peer's sender keeps its message.
		const answer = harness.session.externalAdmission.admit({
			delivery_id: "peer-1",
			text: "peer-1",
			deliverAs: "followUp",
			whenIdle: "start",
		});
		expect(answer).toMatchObject({ kind: "held_draft" });
		await going;
		await harness.session.waitForSettledSessionWork();

		expect(requests()).toContain("next");
		expect(requests()).not.toContain("secret");
		expect(harness.session.pausedHeldInputCount).toBe(1);
	});
});

describe("what a peer's delivery finds and leaves", () => {
	const WARN = DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS;
	const peer = (delivery_id: string, options: Partial<AdmitExternalMessageInput> = {}) =>
		harness.session.externalAdmission.admit({
			delivery_id,
			text: delivery_id,
			deliverAs: "followUp",
			whenIdle: "start",
			...options,
		});
	const waiting = () => harness.session.externalAdmission.list().pending;
	const ended = () => sessionLog(harness).filter(({ event }) => event === "held_start_ended");

	it("a delivery whose own start is held joins the turn of the next one", async () => {
		await hold("before_agent_start", () => void peer("peer-0"));
		vi.advanceTimersByTime(WARN);
		const idle = nextIdle();
		expect(peer("peer-1")).toEqual({ kind: "started", turn_epoch: 1 });
		await idle;

		expect((await transcript()).toSorted()).toEqual(["one", "peer-0", "peer-1"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		expect(waiting()).toEqual([]);
	});

	it("a delivery whose own start is interrupted waits for the next turn, as a queued one does", async () => {
		await hold("before_agent_start", () => void peer("peer-0"));
		await harness.session.abort({ goesOn: true });
		await harness.session.waitForSettledSessionWork();
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(waiting()).toEqual(["peer-0"]);

		const idle = nextIdle();
		expect(peer("peer-1")).toEqual({ kind: "started", turn_epoch: 1 });
		await idle;
		expect((await transcript()).toSorted()).toEqual(["one", "peer-0", "peer-1"]);
		expect(waiting()).toEqual([]);
	});

	it("a delivery whose own start is held goes back to its sender when the session is released", async () => {
		await hold("before_agent_start", () => void peer("peer-0"));
		vi.useRealTimers();
		expect(await abortAndSettle(NO_OTHERS, "handle", harness.session)).toEqual(["peer-0"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(waiting()).toEqual([]);
	});

	it.each([
		["names a turn that isn't running", { expected_turn_id: 99 }],
		["has a turn number that was taken", { start_turn_epoch: 3 }],
	])("a delivery that %s ends nothing", async (_why, options) => {
		const { sent } = await hold("input", () => harness.session.prompt("held"));
		harness.session.externalAdmission.restoreTurnEpoch(3);
		vi.advanceTimersByTime(WARN);
		// As for any input on its way: the sender keeps it, and is told of the turn once that input is through.
		expect(peer("peer-1", options)).toMatchObject({ kind: "held_draft" });
		await expectStillHeld(sent);
	});

	it("a delivery that waits for the person's draft ends nothing", async () => {
		const { sent } = await hold("input", () => harness.session.prompt("held"));
		harness.session.externalAdmission.setEditorSource(() => ({ hold_reason: "draft", revision: 1 }));
		vi.advanceTimersByTime(WARN);
		expect(peer("peer-1")).toMatchObject({ kind: "held_draft" });
		await expectStillHeld(sent);
	});

	it("a delivery behind joined input is told that it waits, and runs after it", async () => {
		await hold("input", () => harness.session.sendUserMessage("held"));
		await harness.session.prompt("typed", { streamingBehavior: "steer" });
		vi.advanceTimersByTime(WARN);
		const idle = nextIdle();
		const answers = [peer("peer-1"), peer("peer-2")];
		await idle;

		expect(answers.map(({ kind }) => kind)).toEqual(["queued", "queued"]);
		const texts = await transcript();
		expect(texts.indexOf("typed")).toBeLessThan(texts.indexOf("peer-1"));
		expect(texts.filter((text) => /peer|typed|held/.test(text)).toSorted()).toEqual(["peer-1", "peer-2", "typed"]);
		expect(waiting()).toEqual([]);
	});

	it.each(["interrupt", "peer_delivery"] as const)("session.log names who held a start ended by %s", async (by) => {
		await hold("input", () => harness.session.sendUserMessage("held"));
		if (by === "interrupt") await harness.session.abort();
		else {
			vi.advanceTimersByTime(WARN);
			const idle = nextIdle();
			peer("peer-1");
			await idle;
		}
		expect(ended()).toEqual([
			expect.objectContaining({
				cause: by,
				stage: "input",
				ageMs: by === "interrupt" ? 0 : WARN,
				extension: expect.stringMatching(/./),
			}),
		]);
	});

	async function expectStillHeld(sent: Promise<unknown>): Promise<void> {
		expect(ended()).toEqual([]);
		release();
		expect(await sent).toBeUndefined();
		expect(getUserTexts(harness)).toEqual(["held"]);
	}
});

it("a client's abort ends a held prompt, and what was queued behind it runs", async () => {
	vi.useRealTimers();
	const entered = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	release = held.resolve;
	let calls = 0;
	const extension = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", async () => {
			if (++calls > 1) return;
			entered.resolve();
			await held.promise;
		});
	};
	const fixture = await createIdentityHarness({ extensionFactories: [extension] });
	harness = { ...fixture.harness, cleanup: () => {} };
	harness.setResponses([fauxAssistantMessage("one")]);
	const rpc = fixture.bind();
	const refused = rpc.send({ type: "prompt", message: "held" });
	await entered.promise;
	expect(await rpc.send({ type: "prompt", message: "typed", streamingBehavior: "followUp" })).toMatchObject({
		success: true,
	});
	const idle = nextIdle();
	expect(await rpc.send({ type: "abort" })).toMatchObject({ success: true });
	expect(await refused).toMatchObject({ success: false });
	await idle;
	expect(getUserTexts(harness)).toEqual(["typed"]);
	held.resolve();
	await fixture.cleanup();
});

/** Leaving a session ends its held prompt, too, but nothing may start a turn in the session that is left. */
describe("a prompt held while its session is left", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		vi.useRealTimers();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it.each([
		["a new session", (runtime: AgentSessionRuntime) => runtime.newSession()],
		["another session", (runtime: AgentSessionRuntime, other: string) => runtime.switchSession(other)],
		["a quit", (runtime: AgentSessionRuntime) => runtime.dispose({ endActiveRun: true })],
		["a release", (runtime: AgentSessionRuntime) => abortAndSettle(NO_OTHERS, "handle", runtime.session)],
	])("%s runs nothing that was queued behind it", async (_what, leave) => {
		vi.useRealTimers();
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		let armed = false;
		const { runtime, faux } = await createRuntimeFixture(cleanups)((pi) => {
			pi.on("before_agent_start", async () => {
				if (!armed) return;
				armed = false;
				entered.resolve();
				await held.promise;
			});
		});
		cleanups.push(() => held.resolve());
		await runtime.session.prompt("hello");
		const other = runtime.session.sessionFile;
		if (other === undefined) throw new Error("no session file");
		await runtime.newSession();
		await runtime.session.bindExtensions({});

		const left = runtime.session;
		const starts: string[] = [];
		left.subscribe((event) => event.type === "agent_start" && starts.push(event.type));
		const calls = faux.state.callCount;
		armed = true;
		const prompt = left.prompt("held").catch((error: unknown) => error);
		await entered.promise;
		await left.prompt("typed", { streamingBehavior: "followUp" });

		await leave(runtime, other);
		expect(await prompt).toMatchObject({ name: "AbortError" });
		held.resolve();
		expect(starts).toEqual([]);
		expect(faux.state.callCount).toBe(calls);
		expect(left.getQueuedInputs().map(({ text }) => text)).toEqual(["typed"]);
	});
});

it.each(STAGES)("a prompt goes on when its own %s handler aborts the running turn", async (stage) => {
	const extension = (pi: ExtensionAPI) => {
		if (stage === "input") pi.on("input", (_event, ctx) => ctx.abort());
		else pi.on("before_agent_start", (_event, ctx) => ctx.abort());
	};
	harness = await createHarness({ persistSession: true, extensionFactories: [extension] });
	harness.setResponses([fauxAssistantMessage("one")]);
	await harness.session.prompt("sent");
	expect(await transcript()).toEqual(["sent", "one"]);
});

it("an extension's own turn ends the same way, and its message waits for the next one", async () => {
	await hold("before_agent_start", () =>
		harness.session.sendCustomMessage(
			{ customType: "wake", content: "wake up", display: true },
			{ triggerTurn: true },
		),
	);
	await harness.session.abort({ goesOn: true });
	await harness.session.waitForSettledSessionWork();
	expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	expect(harness.session.isSessionBusy).toBe(false);

	await harness.session.prompt("next");
	expect((await transcript()).filter((text) => text === "wake up")).toHaveLength(1);
});
