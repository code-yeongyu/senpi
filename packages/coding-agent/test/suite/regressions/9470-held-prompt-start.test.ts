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

	it("reports no idle session while an input is still being recorded as its run ends", async () => {
		const recorded = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		release = written.resolve;
		let second: Promise<void> | undefined;
		harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", async () => {
						if (second !== undefined) return;
						const { sessionManager } = harness;
						const persistHeader = sessionManager.persistHeaderNow.bind(sessionManager);
						sessionManager.persistHeaderNow = async () => {
							sessionManager.persistHeaderNow = persistHeader;
							recorded.resolve();
							await written.promise;
							await persistHeader();
						};
						second = harness.session.prompt("second", {
							streamingBehavior: "followUp",
							clientMessageId: "m-9470",
						});
						await recorded.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		const edges: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_start") edges.push("run");
			else if (event.type === "session_lifecycle" && event.lifecycle.state === "done") edges.push("done");
		});

		await harness.session.prompt("first");
		await harness.session.waitForIdle();
		written.resolve();
		await second;
		await harness.session.waitForIdle();
		await harness.session.waitForSessionWork();

		expect(edges.slice(0, 2)).toEqual(["run", "run"]);
		expect(getUserTexts(harness)).toEqual(["first", "second"]);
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
