/**
 * senpi#10292: after `resume_session` with `mode: "release"`, the notices kept during a Stop ride the next message.
 * The release starts no turn and the notices stay counted until a turn delivers them; a Stop during that turn keeps
 * them for the next release, as it does without `mode: "release"`.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";
import { getMessageText, type HarnessOptions } from "../harness.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Client = ReturnType<Fixture["bind"]>;
type Answer = {
	success: boolean;
	error?: string;
	data?: { disposition?: string; heldAsNotice?: boolean; resumed?: boolean; turnStarted?: boolean };
};

const NOTICE = "Synthetic background process finished.";
const SECOND_NOTICE = "Build finished in the background.";

const send = async (client: Client, command: object): Promise<Answer> => (await client.send(command)) as Answer;

async function settle(fixture: Fixture): Promise<void> {
	await fixture.session.waitForIdle();
	await new Promise<void>((resolve) => queueMicrotask(resolve));
	await fixture.session.waitForIdle();
}

async function finishPrompts(client: Client): Promise<void> {
	await Promise.all(client.handler.pendingPrompts());
}

/** The user messages of the newest turn in one request, never the earlier history. */
function newestUserMessages(context: { messages: readonly { role: string; content: unknown }[] }): string[] {
	const texts: string[] = [];
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (message === undefined) continue;
		if (message.role === "user") texts.unshift(getMessageText(message));
		else if (message.role === "toolResult") continue;
		else break;
	}
	return texts;
}

function countIn(texts: readonly string[], needle: string): number {
	return texts.filter((text) => text.includes(needle)).length;
}

async function stopFixture(
	fixtures: Fixture[],
	extensionFactories: HarnessOptions["extensionFactories"] = [],
): Promise<{
	fixture: Fixture;
	human: Client;
	auto: Client;
	started: () => Promise<void>;
	release: () => void;
	seen: string[][];
}> {
	const waiters: Array<() => void> = [];
	const gates: Array<() => void> = [];
	const fixture = await createIdentityHarness({
		extensionFactories,
		tools: [
			{
				name: "hold",
				label: "Hold",
				description: "Deterministic interrupt boundary, one gate per call",
				parameters: Type.Object({}),
				execute: async () => {
					waiters.shift()?.();
					await new Promise<void>((resolve) => gates.push(resolve));
					return { content: [{ type: "text", text: "released" }], details: {} };
				},
			},
		],
	});
	fixtures.push(fixture);
	await fixture.session.bindExtensions({ mode: "rpc" });
	const seen: string[][] = [];
	const toolTurn = (context: { messages: readonly { role: string; content: unknown }[] }) => {
		seen.push(newestUserMessages(context));
		return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
	};
	fixture.harness.setResponses([
		toolTurn,
		toolTurn,
		(context) => {
			seen.push(newestUserMessages(context));
			return fauxAssistantMessage("final answer");
		},
		fauxAssistantMessage("spare"),
	]);
	const human = fixture.bind();
	await send(human, { type: "set_client_info", capabilities: ["interactive_user"] });
	const auto = fixture.bind();
	return {
		fixture,
		human,
		auto,
		started: () => new Promise<void>((resolve) => waiters.push(resolve)),
		release: () => gates.shift()?.(),
		seen,
	};
}

describe("senpi#10292 release mode delivers kept notices on the next message", () => {
	const fixtures: Fixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	it("carries each kept notice once on the next prompt after a release, and settles the notice count", async () => {
		const { fixture, human, auto, started, release, seen } = await stopFixture(fixtures);
		const first = started();
		await send(human, { type: "prompt", message: "Work on it" });
		await first;
		const stop = send(human, { type: "abort", intent: "stop", awaitIdle: true });
		release();
		await stop;
		await settle(fixture);

		for (const notice of [NOTICE, SECOND_NOTICE]) {
			expect(await send(auto, { type: "prompt", message: notice })).toMatchObject({
				success: true,
				data: { disposition: "handled", heldAsNotice: true },
			});
		}
		await settle(fixture);
		const pauseSeq = ((await send(human, { type: "get_state" })) as { data?: { pause?: { pauseSeq?: number } } }).data
			?.pause?.pauseSeq;
		expect(await send(human, { type: "get_state" })).toMatchObject({
			data: { paused: true, pausedNoticeCount: 2 },
		});
		expect(fixture.harness.faux.state.callCount).toBe(1);

		// mode: "release" starts no turn and keeps the notices until a turn delivers them.
		const released = await send(human, {
			type: "resume_session",
			mode: "release",
			...(pauseSeq === undefined ? {} : { expectedSeq: pauseSeq }),
		});
		await settle(fixture);
		expect(released).toMatchObject({ data: { resumed: true, turnStarted: false } });
		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect(await send(human, { type: "get_state" })).toMatchObject({
			data: { paused: false, pausedNoticeCount: 2 },
		});

		// The next prompt carries each notice once in its request and settles the notice count.
		fixture.harness.setResponses([
			(context) => {
				seen.push(newestUserMessages(context));
				return fauxAssistantMessage("final answer");
			},
		]);
		await send(auto, { type: "prompt", message: "Carry on" });
		await finishPrompts(auto);
		await settle(fixture);
		expect(fixture.harness.faux.state.callCount).toBe(2);
		expect(seen).toHaveLength(2);
		expect(countIn(seen[1] ?? [], NOTICE)).toBe(1);
		expect(countIn(seen[1] ?? [], SECOND_NOTICE)).toBe(1);
		expect(await send(human, { type: "get_state" })).toMatchObject({
			data: { paused: false, pausedNoticeCount: 0 },
		});
	});

	it.each(["released", "held"] as const)(
		"a Stop during the delivering turn (%s) keeps the notices for the next release",
		async (path) => {
			const { fixture, human, auto, started, release, seen } = await stopFixture(fixtures);
			const first = started();
			await send(human, { type: "prompt", message: "Work on it" });
			await first;
			const stop = send(human, { type: "abort", intent: "stop", awaitIdle: true });
			release();
			await stop;
			await settle(fixture);
			expect(await send(auto, { type: "prompt", message: NOTICE })).toMatchObject({
				success: true,
				data: { disposition: "handled", heldAsNotice: true },
			});
			await settle(fixture);
			expect(await send(human, { type: "get_state" })).toMatchObject({
				data: { paused: true, pausedNoticeCount: 1 },
			});

			if (path === "released") {
				const pauseSeq = (
					(await send(human, { type: "get_state" })) as {
						data?: { pause?: { pauseSeq?: number } };
					}
				).data?.pause?.pauseSeq;
				await send(human, {
					type: "resume_session",
					mode: "release",
					...(pauseSeq === undefined ? {} : { expectedSeq: pauseSeq }),
				});
				await settle(fixture);
				expect(fixture.harness.faux.state.callCount).toBe(1);
			}

			// The delivering turn carries the notice once, then a Stop lands while its tool runs.
			const delivering = started();
			await send(human, { type: "prompt", message: "Carry on" });
			await delivering;
			expect(countIn(seen[1] ?? [], NOTICE)).toBe(1);

			const newerStop = send(human, { type: "abort", intent: "stop", awaitIdle: true });
			release();
			await newerStop;
			await settle(fixture);

			expect(await send(human, { type: "get_state" })).toMatchObject({
				data: { paused: true, pausedNoticeCount: 1 },
			});

			// The next release still delivers the kept notice, once in its newest turn.
			await send(human, { type: "resume_session" });
			await finishPrompts(human);
			await settle(fixture);
			expect(countIn(seen[2] ?? [], NOTICE)).toBe(1);
			expect(await send(human, { type: "get_state" })).toMatchObject({
				data: { paused: false, pausedNoticeCount: 0 },
			});
		},
	);

	it("stays released when a command starts no turn after two Stops", async () => {
		const { fixture, human, auto, started, release } = await stopFixture(fixtures, [
			(pi) => pi.registerCommand("noop", { description: "Starts no turn", handler: async () => {} }),
		]);
		const stopDuring = async (message: string): Promise<void> => {
			const running = started();
			await send(human, { type: "prompt", message });
			await running;
			const stop = send(human, { type: "abort", intent: "stop", awaitIdle: true });
			release();
			await stop;
			await settle(fixture);
		};
		await stopDuring("Work on it");
		await send(auto, { type: "prompt", message: NOTICE });
		await settle(fixture);
		await stopDuring("Carry on");

		await send(human, { type: "resume_session", mode: "release" });
		await settle(fixture);
		const released = { data: { paused: false, pausedNoticeCount: 1 } };
		expect(await send(human, { type: "get_state" })).toMatchObject(released);

		await send(human, { type: "prompt", message: "/noop" });
		await finishPrompts(human);
		await settle(fixture);
		expect(fixture.harness.faux.state.callCount).toBe(2);
		expect(await send(human, { type: "get_state" })).toMatchObject(released);
	});

	it("leaves the wakes of a paused run alone while the run's fence stands", async () => {
		const runRef = { kind: "dag", id: "r1" } as const;
		let api: ExtensionAPI | undefined;
		let context: ExtensionContext | undefined;
		const { fixture, human } = await stopFixture(fixtures, [
			(pi) => {
				api = pi;
				pi.on("session_start", (_event, ctx) => void (context = ctx));
			},
		]);
		context?.fenceRun?.(runRef);
		const details = { runRef };
		api?.sendMessage(
			{ customType: "senpi-task.completion", content: NOTICE, display: false, details },
			{ triggerTurn: true },
		);
		await settle(fixture);
		const fenced = { data: { paused: false, pausedNoticeCount: 1 } };
		expect(await send(human, { type: "get_state" })).toMatchObject(fenced);

		let request: string[] = [];
		fixture.harness.setResponses([
			(context) => {
				request = newestUserMessages(context);
				return fauxAssistantMessage("answer to the person");
			},
		]);
		await send(human, { type: "prompt", message: "Something else" });
		await finishPrompts(human);
		await settle(fixture);

		expect(countIn(request, "Something else")).toBe(1);
		expect(countIn(request, NOTICE)).toBe(0);
		expect(await send(human, { type: "get_state" })).toMatchObject(fenced);
	});

	it("without kept notices leaves a session that never had a hold unchanged", async () => {
		const fixture = await createIdentityHarness();
		fixtures.push(fixture);
		const seen: string[][] = [];
		fixture.harness.setResponses([
			(context) => {
				seen.push(newestUserMessages(context));
				return fauxAssistantMessage("ok");
			},
		]);
		const human = fixture.bind();
		await send(human, { type: "set_client_info", capabilities: ["interactive_user"] });

		await send(human, { type: "prompt", message: "Hello there" });
		await finishPrompts(human);
		await settle(fixture);

		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect(seen).toEqual([["Hello there"]]);
		expect(await send(human, { type: "get_state" })).toMatchObject({
			data: { paused: false, pausedNoticeCount: 0 },
		});
	});

	it("without kept notices leaves a released Stop unchanged", async () => {
		const fixture = await createIdentityHarness();
		fixtures.push(fixture);
		await fixture.session.bindExtensions({ mode: "rpc" });
		const seen: string[][] = [];
		fixture.harness.setResponses([
			(context) => {
				seen.push(newestUserMessages(context));
				return fauxAssistantMessage("ok");
			},
		]);
		const human = fixture.bind();
		await send(human, { type: "set_client_info", capabilities: ["interactive_user"] });
		await fixture.session.stop();
		const pauseSeq = ((await send(human, { type: "get_state" })) as { data?: { pause?: { pauseSeq?: number } } }).data
			?.pause?.pauseSeq;

		const released = await send(human, {
			type: "resume_session",
			mode: "release",
			...(pauseSeq === undefined ? {} : { expectedSeq: pauseSeq }),
		});
		await settle(fixture);
		expect(released).toMatchObject({ data: { resumed: true, turnStarted: false } });
		expect(fixture.harness.faux.state.callCount).toBe(0);

		await send(human, { type: "prompt", message: "Hello there" });
		await finishPrompts(human);
		await settle(fixture);

		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect(seen).toEqual([["Hello there"]]);
		expect(await send(human, { type: "get_state" })).toMatchObject({
			data: { paused: false, pausedNoticeCount: 0 },
		});
	});
});
