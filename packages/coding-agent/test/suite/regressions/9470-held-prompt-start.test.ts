// senpi#9470 regression: a prompt whose preflight waited on an extension handler that never returned kept the start
// claim with no run active. Every later input only queued, an interrupt changed nothing, and no log line said why.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS } from "../../../src/core/settings-manager.ts";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

type PreflightEvent = "input" | "before_agent_start";

/** An extension whose first `event` handler call stays open until `release`; `entered` resolves once it runs. */
function heldPreflight(event: PreflightEvent) {
	const entered = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	let calls = 0;
	const hold = async (): Promise<void> => {
		calls += 1;
		if (calls > 1) return;
		entered.resolve();
		await held.promise;
	};
	const extension = (pi: ExtensionAPI): void => {
		if (event === "input") pi.on("input", hold);
		else pi.on("before_agent_start", hold);
	};
	return { extension, entered: entered.promise, release: held.resolve };
}

function nextIdle(harness: Harness): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_idle") return;
			unsubscribe();
			resolve();
		});
	});
}

function sessionLog(harness: Harness): Array<Record<string, unknown>> {
	const path = join(harness.tempDir, "agent", "logs", "session.log");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf-8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("a prompt start held by its preflight (senpi#9470)", () => {
	let harness: Harness;
	let release: () => void;

	beforeEach(() => {
		release = () => {};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	});

	afterEach(() => {
		release();
		vi.useRealTimers();
		harness.cleanup();
	});

	async function holdExtensionPrompt(event: PreflightEvent): Promise<void> {
		const preflight = heldPreflight(event);
		release = preflight.release;
		harness = await createHarness({ persistSession: true, extensionFactories: [preflight.extension] });
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		void harness.session.sendUserMessage("from the extension");
		await preflight.entered;
	}

	describe.each<PreflightEvent>(["input", "before_agent_start"])("in a %s handler", (event) => {
		it("runs both inputs once when a person types after the stall was reported", async () => {
			await holdExtensionPrompt(event);
			vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS);

			const idle = nextIdle(harness);
			await harness.session.prompt("typed", { streamingBehavior: "steer" });
			await idle;

			expect(getUserTexts(harness).toSorted()).toEqual(["from the extension", "typed"]);
			expect(harness.eventsOfType("agent_start")).toHaveLength(1);
			expect(harness.session.isSessionBusy).toBe(false);
		});

		it("names the holder, its stage and its age in session.log", async () => {
			await holdExtensionPrompt(event);
			vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS);

			const log = sessionLog(harness);
			expect(log).toContainEqual(
				expect.objectContaining({ event: "extension_handler_stalled", handlerEvent: event, stage: "warn" }),
			);
			expect(log).toContainEqual(
				expect.objectContaining({
					event: "session_held_without_run",
					kind: "prompt_start",
					stage: event,
					ageMs: DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS,
				}),
			);
		});

		it("keeps waiting on a handler that is only slow", async () => {
			await holdExtensionPrompt(event);
			vi.advanceTimersByTime(DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS - 1);

			await harness.session.prompt("typed", { streamingBehavior: "steer" });
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
			expect(sessionLog(harness).map((line) => line.event)).not.toContain("session_held_without_run");

			const idle = nextIdle(harness);
			release();
			await idle;
			expect(getUserTexts(harness).toSorted()).toEqual(["from the extension", "typed"]);
		});
	});

	it.each<PreflightEvent>(["input", "before_agent_start"])(
		"records an idle session once a prompt is cancelled while its %s handler still runs",
		async (event) => {
			let calls = 0;
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			release = held.resolve;
			const holdSecond = async (): Promise<void> => {
				calls += 1;
				if (calls !== 2) return;
				entered.resolve();
				await held.promise;
			};
			harness = await createHarness({
				persistSession: true,
				extensionFactories: [
					(pi) => {
						if (event === "input") pi.on("input", holdSecond);
						else pi.on("before_agent_start", holdSecond);
					},
				],
			});
			harness.setResponses([fauxAssistantMessage("first")]);
			await harness.session.prompt("hello");
			const cancel = new AbortController();
			const cancelled = harness.session
				.prompt("cancelled", { signal: cancel.signal, source: "extension" })
				.catch((error: unknown) => error);
			await entered.promise;
			harness.session.refreshLifecycle();
			expect(harness.session.lifecycle.state).toBe("running");

			const done = new Promise<void>((resolve) => {
				harness.session.subscribe((change) => {
					if (change.type === "session_lifecycle" && change.lifecycle.state === "done") resolve();
				});
			});
			cancel.abort();
			await done;

			expect(harness.session.isSessionBusy).toBe(false);
			release();
			expect(await cancelled).toMatchObject({ name: "AbortError" });
		},
	);

	it("reports no idle session while an input that gave up its start claim is still being recorded", async () => {
		const compacting = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		harness = await createHarness({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						compacting.resolve();
						await finish.promise;
						const { firstKeptEntryId, tokensBefore } = preparation;
						return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } };
					});
				},
			],
		});
		const { session, sessionManager } = harness;
		harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
		await session.prompt("first");
		await session.prompt("second");
		const compact: unknown = Reflect.get(session, "_runAutoCompaction");
		if (typeof compact !== "function") throw new Error("Expected AgentSession._runAutoCompaction");
		const compaction = Promise.resolve(compact.call(session, "threshold", false));
		await compacting.promise;
		const recording = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		release = () => {
			finish.resolve();
			written.resolve();
		};
		const persistHeader = sessionManager.persistHeaderNow.bind(sessionManager);
		sessionManager.persistHeaderNow = async () => {
			sessionManager.persistHeaderNow = persistHeader;
			recording.resolve();
			await written.promise;
			await persistHeader();
		};
		const edges: string[] = [];
		session.subscribe((event) => {
			if (event.type === "agent_start") edges.push("run");
			else if (event.type === "session_lifecycle" && event.lifecycle.state === "done") edges.push("done");
		});

		const third = session.prompt("third", {
			streamingBehavior: "followUp",
			clientMessageId: "m-9470",
			source: "extension",
		});
		await recording.promise;
		finish.resolve();
		await compaction;
		await session.waitForSessionWork();
		expect(edges).toEqual([]);
		written.resolve();
		await third;
		await session.waitForIdle();

		expect(edges[0]).toBe("run");
		expect(getUserTexts(harness).at(-1)).toBe("third");
	});

	it("records an idle session again after an extension handled the input", async () => {
		harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => (event.text === "mine" ? { action: "handled" } : undefined));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first")]);
		await harness.session.prompt("hello");
		expect(harness.session.lifecycle.state).toBe("done");

		await harness.session.prompt("mine");
		expect(harness.session.lifecycle.state).toBe("done");
	});
});
