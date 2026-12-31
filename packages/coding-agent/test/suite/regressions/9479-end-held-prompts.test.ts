/**
 * A prompt that waits on an extension's handler holds the session's next turn (senpi#9479). An interrupt ends it at once,
 * a peer's delivery once the handler was reported as stalled. It never runs without its handler, also not later.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS } from "../../../src/core/settings-manager.ts";
import { abortAndSettle } from "../../../src/modes/rpc/session-release-interrupt.ts";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.ts";

type Stage = "input" | "before_agent_start";
const STAGES: Stage[] = ["input", "before_agent_start"];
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
	harness = await createHarness({ persistSession: true, extensionFactories: [extension] });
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

	it("keeps what was typed behind it in the queue after a Stop", async () => {
		await hold(stage, () => harness.session.prompt("held"));
		await harness.session.prompt("typed", { streamingBehavior: "followUp" });
		await harness.session.stop();
		await harness.session.waitForSettledSessionWork();

		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(harness.session.getQueuedInputs().map(({ text }) => text)).toEqual(["typed"]);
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
