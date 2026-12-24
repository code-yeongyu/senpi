import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { createHarness, type Harness } from "../harness.ts";

const NOTE = { customType: "background-note", content: "a background job finished", display: true };
const KEPT = [
	["triggerTurn: false", { triggerTurn: false }],
	["deliverAs: steer", { deliverAs: "steer" }],
	["deliverAs: nextTurn", { triggerTurn: true, deliverAs: "nextTurn" }],
] as const;

describe("a custom message that asks for no turn, sent around a stop", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(register: (pi: ExtensionAPI) => void, tools: AgentTool[] = []) {
		const harness = await createHarness({ tools, persistSession: true, extensionFactories: [register] });
		harnesses.push(harness);
		const requests: string[] = [];
		const answer = (text: string) => (context: { messages: unknown[] }) => {
			requests.push(JSON.stringify(context.messages));
			return fauxAssistantMessage(text);
		};
		return { harness, requests, answer };
	}

	async function expectDeliveredOnce(harness: Harness, requests: string[]) {
		await harness.session.waitForIdle();
		expect(requests).toHaveLength(0);

		await harness.session.prompt("next");

		expect(requests).toHaveLength(1);
		expect(requests[0]?.split(NOTE.content)).toHaveLength(2);
		const entries = await harness.sessionManager.getBranch();
		expect(entries.filter((entry) => entry.type === "custom_message")).toHaveLength(1);
		expect(harness.session.workObligations.activeCount).toBe(0);
	}

	it.each(KEPT)(
		"keeps one sent from agent_settled when the stop lands in that window (%s)",
		async (_label, options) => {
			let stopping: Promise<void> | undefined;
			const { harness, requests, answer } = await setup((pi) => {
				pi.on("agent_settled", () => {
					if (stopping) return;
					pi.sendMessage(NOTE, options);
					stopping = harness.session.abort();
				});
			});
			harness.setResponses([fauxAssistantMessage("first"), answer("second")]);

			await harness.session.prompt("start");
			await stopping;

			await expectDeliveredOnce(harness, requests);
		},
	);

	it.each(KEPT)("keeps one that waits for the session file when the stop lands (%s)", async (_label, options) => {
		const running = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Runs until it is stopped",
			parameters: Type.Object({}),
			execute: async (_id, _params, signal) => {
				const stopped = new Promise<void>((resolve) =>
					signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				running.resolve();
				await stopped;
				return { content: [{ type: "text", text: "stopped" }], details: {} };
			},
		};
		const { harness, requests, answer } = await setup(() => {}, [tool]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
			answer("second"),
		]);
		const run = harness.session.prompt("start");
		await running.promise;

		const written = Promise.withResolvers<void>();
		const persistHeaderNow = harness.sessionManager.persistHeaderNow.bind(harness.sessionManager);
		harness.sessionManager.persistHeaderNow = () => written.promise;
		const sent = harness.session.sendCustomMessage(NOTE, options);
		harness.sessionManager.persistHeaderNow = persistHeaderNow;
		const stopping = harness.session.abort();
		written.resolve();
		await Promise.all([sent, stopping, run]);

		await expectDeliveredOnce(harness, requests);
	});

	it("gives one sent from agent_end to the next request", async () => {
		let sent = false;
		const { harness, requests, answer } = await setup((pi) => {
			pi.on("agent_end", () => {
				if (sent) return;
				sent = true;
				pi.sendMessage(NOTE, { triggerTurn: false });
			});
		});
		harness.setResponses([fauxAssistantMessage("first"), answer("second")]);

		await harness.session.prompt("start");

		await expectDeliveredOnce(harness, requests);
	});

	it("writes the messages held at the end of a run when the session file refuses one of them", async () => {
		let sent = false;
		const { harness, requests, answer } = await setup((pi) => {
			pi.on("agent_end", () => {
				if (sent) return;
				sent = true;
				pi.sendMessage({ ...NOTE, content: "refused note" }, { triggerTurn: false });
				pi.sendMessage(NOTE, { triggerTurn: false });
			});
		});
		const append = harness.sessionManager.appendCustomMessageEntry.bind(harness.sessionManager);
		harness.sessionManager.appendCustomMessageEntry = (...args) => {
			if (args[1] === "refused note") throw new Error("disk full");
			return append(...args);
		};
		harness.setResponses([fauxAssistantMessage("first"), answer("second")]);

		await expect(harness.session.prompt("start")).rejects.toThrow("disk full");

		await expectDeliveredOnce(harness, requests);
		expect(requests[0]).not.toContain("refused note");
		expect(harness.eventsOfType("transcript_write_failed")).toHaveLength(1);
	});

	it("still drops a send that would start a turn when the stop lands in the settle window", async () => {
		let stopping: Promise<void> | undefined;
		const { harness, requests, answer } = await setup((pi) => {
			pi.on("agent_settled", () => {
				if (stopping) return;
				pi.sendMessage(NOTE, { triggerTurn: true });
				stopping = harness.session.abort();
			});
		});
		harness.setResponses([fauxAssistantMessage("first"), answer("second")]);

		await harness.session.prompt("start");
		await stopping;
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(0);
		expect(harness.session.messages.filter((message) => message.role === "custom")).toHaveLength(0);
	});
});
