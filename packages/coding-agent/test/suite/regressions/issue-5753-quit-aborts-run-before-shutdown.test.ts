import { readFileSync } from "node:fs";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import {
	AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
} from "../../../src/core/agent-session-runtime.ts";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import { createGoal, readGoal } from "../../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../../src/core/extensions/builtin/goal/store-ref.ts";
import { executionCallKey } from "../../../src/core/session-call-keys.ts";
import { createHarness, getAssistantTexts } from "../harness.ts";
import { reservationStep } from "../rpc-worker-reservation-support.ts";

// senpi#5753: quitting the TUI mid-turn disposed the runtime while its run was still active: `session_shutdown` tore down
// extension resources under a running tool, the tool failed, and the dying process sent the failure to the
// model in one more provider request (and an active goal kept queueing continuations). A quit must end the run
// before extensions shut down, the way a session replacement already does.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("quitting while a tool runs ends the run before shutdown and sends no further provider request", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const resourceGone = Promise.withResolvers<never>();
	// Another extension's shutdown work (a sync flush, a socket close) keeps the process alive a while.
	const shutdownWork = Promise.withResolvers<void>();
	const slowTool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Waits on an extension-owned resource",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, signal) => {
			toolStarted.resolve();
			const aborted = new Promise<never>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return await Promise.race([resourceGone.promise, aborted]);
		},
	};
	const h = await createHarness({
		tools: [slowTool],
		extensionFactories: [
			(pi) => {
				pi.on("session_shutdown", () => {
					resourceGone.reject(new Error("resource disposed"));
				});
			},
			(pi) => {
				pi.on("session_shutdown", async () => {
					await shutdownWork.promise;
				});
			},
		],
	});
	cleanups.push(h.cleanup);
	let providerCalls = 0;
	const requestAfterQuit = Promise.withResolvers<"request after quit">();
	const stream = h.session.agent.streamFunction;
	h.session.agent.streamFunction = (...args) => {
		providerCalls++;
		if (providerCalls > 1) requestAfterQuit.resolve("request after quit");
		return stream(...args);
	};
	h.setResponses([
		fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("answered after quit"),
	]);
	const services: AgentSessionServices = {
		cwd: h.tempDir,
		agentDir: h.tempDir,
		authStorage: h.authStorage,
		modelRegistry: h.modelRegistry,
		modelRuntime: h.session.modelRuntime,
		settingsManager: h.settingsManager,
		resourceLoader: h.session.resourceLoader,
		diagnostics: [],
	};
	const factory: CreateAgentSessionRuntimeFactory = async () => {
		throw new Error("no replacement in this test");
	};
	const runtime = new AgentSessionRuntime(h.session, services, factory);

	const turn = h.session.prompt("start the slow work").catch(() => {});
	await toolStarted.promise;
	const disposed = runtime.dispose({ processExit: true, endActiveRun: true });
	const outcome = await reservationStep(
		"quit-turn-outcome",
		Promise.race([turn.then(() => "settled" as const), requestAfterQuit.promise]),
	);
	shutdownWork.resolve();
	await disposed;

	expect(outcome).toBe("settled");
	expect(providerCalls).toBe(1);
	expect(getAssistantTexts(h)).not.toContain("answered after quit");
});

it("quitting while a goal's turn runs stops the goal like an interrupt, so the next resume asks before it continues", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const slowTool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Runs until aborted",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, signal) => {
			toolStarted.resolve();
			return await new Promise<never>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};
	const h = await createHarness({ tools: [slowTool], extensionFactories: [goalExtension] });
	cleanups.push(h.cleanup);
	const ref = goalStoreRef(h.sessionManager, h.tempDir);
	await createGoal(ref, "Finish the slow work");
	h.setResponses([fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" })]);
	const services: AgentSessionServices = {
		cwd: h.tempDir,
		agentDir: h.tempDir,
		authStorage: h.authStorage,
		modelRegistry: h.modelRegistry,
		modelRuntime: h.session.modelRuntime,
		settingsManager: h.settingsManager,
		resourceLoader: h.session.resourceLoader,
		diagnostics: [],
	};
	const runtime = new AgentSessionRuntime(h.session, services, async () => {
		throw new Error("no replacement in this test");
	});

	const turn = h.session.prompt("work on the goal").catch(() => {});
	await toolStarted.promise;
	await runtime.dispose({ processExit: true, endActiveRun: true });
	await reservationStep("goal-quit-turn-settled", turn);

	expect((await readGoal(ref))?.status).toBe("blocked");
});

it("a turn an extension holds cannot delay quit past the quit budget (#3711)", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const slowTool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Runs until aborted",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, signal) => {
			toolStarted.resolve();
			return await new Promise<never>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	};
	const held = Promise.withResolvers<void>();
	const h = await createHarness({
		tools: [slowTool],
		settings: { sessionShutdownQuitBudgetMs: 200 },
		extensionFactories: [
			(pi) => {
				pi.on("tool_execution_end", async () => {
					await held.promise;
				});
			},
		],
	});
	cleanups.push(h.cleanup);
	cleanups.push(() => held.resolve());
	h.setResponses([fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" })]);
	const services: AgentSessionServices = {
		cwd: h.tempDir,
		agentDir: h.tempDir,
		authStorage: h.authStorage,
		modelRegistry: h.modelRegistry,
		modelRuntime: h.session.modelRuntime,
		settingsManager: h.settingsManager,
		resourceLoader: h.session.resourceLoader,
		diagnostics: [],
	};
	const runtime = new AgentSessionRuntime(h.session, services, async () => {
		throw new Error("no replacement in this test");
	});
	void h.session.prompt("work").catch(() => {});
	await toolStarted.promise;
	const quitStarted = performance.now();
	await reservationStep("held-turn-quit-within-budget", runtime.dispose({ processExit: true, endActiveRun: true }));
	// Without the budget, the abort waits for the held handler until the 10 s turn-deadline grace releases it.
	expect(performance.now() - quitStarted).toBeLessThan(3_000);
	const persistedSlowResults = async () => {
		let count = 0;
		for await (const entry of h.sessionManager.entries()) {
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "slow")
				count++;
		}
		return count;
	};
	expect(await persistedSlowResults()).toBe(1);
	const resultMessageEnded = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "toolResult") resultMessageEnded.resolve();
	});
	held.resolve();
	await reservationStep("held-result-message-end", resultMessageEnded.promise);
	unsubscribe();
	expect(await persistedSlowResults()).toBe(1);
});

// senpi#8708: the quit that outlived its budget persists a held assistant end itself. A bridge-started call's block
// joins the key its execution start already carried live only when the end is observed, so the persisted key must be
// the live one whether the end is processed before the quit or persisted by it.
it.each(["released before the quit", "held past the quit budget"] as const)(
	"a bridge-started call's assistant end %s persists the key the call carried live, once (#8708)",
	async (hold) => {
		const toolStarted = Promise.withResolvers<void>();
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "Runs until aborted",
			parameters: Type.Object({}),
			execute: async (_toolCallId, _params, signal) => {
				toolStarted.resolve();
				return await new Promise<never>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
			},
		};
		const carriesBridgeCall = (message: AgentMessage) =>
			message.role === "assistant" &&
			message.content.some((part) => part.type === "toolCall" && part.id === "bridge-1");
		const held = Promise.withResolvers<void>();
		const h = await createHarness({
			persistSession: true,
			tools: [slowTool],
			settings: { sessionShutdownQuitBudgetMs: 100 },
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async (event) => {
						if (carriesBridgeCall(event.message)) await held.promise;
					});
				},
			],
		});
		cleanups.push(h.cleanup);
		cleanups.push(() => held.resolve());
		h.setResponses([fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" })]);
		const services: AgentSessionServices = {
			cwd: h.tempDir,
			agentDir: h.tempDir,
			authStorage: h.authStorage,
			modelRegistry: h.modelRegistry,
			modelRuntime: h.session.modelRuntime,
			settingsManager: h.settingsManager,
			resourceLoader: h.session.resourceLoader,
			diagnostics: [],
		};
		const runtime = new AgentSessionRuntime(h.session, services, async () => {
			throw new Error("no replacement in this test");
		});
		void h.session.prompt("work").catch(() => {});
		await toolStarted.promise;
		let liveKey: string | undefined;
		const bridgeEndDelivered = Promise.withResolvers<void>();
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolCallId === "bridge-1")
				liveKey = executionCallKey(event);
			if (event.type === "message_end" && carriesBridgeCall(event.message)) bridgeEndDelivered.resolve();
		});

		// The execution starts while the assistant message is open; its block appears only in the terminal message.
		const message = fauxAssistantMessage([fauxToolCall("bridged", {}, { id: "bridge-1" })], {
			stopReason: "toolUse",
		});
		await h.session.agent.emitExternalEvent({ type: "message_start", message: { ...message, content: [] } });
		await h.session.agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "bridge-1",
			toolName: "bridged",
			args: {},
		});
		await h.session.agent.emitExternalEvent({ type: "message_end", message });
		if (hold === "released before the quit") {
			held.resolve();
			await reservationStep("bridge-end-persisted-before-quit", bridgeEndDelivered.promise);
		}
		await reservationStep("bridge-quit", runtime.dispose({ processExit: true, endActiveRun: true }));
		const persistedKeys = () =>
			readFileSync(h.sessionManager.getSessionFile() ?? expect.unreachable("no session file"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.type === "message" && carriesBridgeCall(entry.message))
				.map((entry) => entry.message.content[0].runtimeItemKey);

		expect(liveKey).toMatch(/^exe:/);
		expect(persistedKeys()).toEqual([liveKey]);
		if (hold === "held past the quit budget") {
			// Its queued processing still delivers the held end once the hold lets go, and writes no second entry.
			const lateEnd = Promise.withResolvers<void>();
			const unsubscribe = h.session.subscribe((event) => {
				if (event.type === "message_end" && carriesBridgeCall(event.message)) lateEnd.resolve();
			});
			held.resolve();
			await reservationStep("held-bridge-end-delivered", lateEnd.promise);
			unsubscribe();
			expect(persistedKeys()).toEqual([liveKey]);
		}
	},
);
