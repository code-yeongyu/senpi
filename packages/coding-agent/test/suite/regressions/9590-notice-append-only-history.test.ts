import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9590: a message sent during a tool run without starting a turn was missing from the rest of that turn and then
// appeared in the middle of the next turn's history, so everything after it was written to the prompt cache again.
const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const work: AgentTool = {
	name: "work",
	label: "Work",
	description: "Does some work",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "worked" }], details: {} }),
};

/** Runs two turns, three requests with a tool call in the first, and returns the messages of every request. */
async function requestsOf(notify: (pi: ExtensionAPI) => void): Promise<string[][]> {
	const harness = await createHarness({ tools: [work], extensionFactories: [notify] });
	harnesses.push(harness);
	const requests: string[][] = [];
	const answer = (message: ReturnType<typeof fauxAssistantMessage>) => (context: Context) => {
		requests.push(context.messages.map(({ role, content }) => JSON.stringify({ role, content })));
		return message;
	};
	const call = () => answer(fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }));
	harness.setResponses([
		call(),
		call(),
		answer(fauxAssistantMessage("first done")),
		answer(fauxAssistantMessage("second done")),
	]);
	await harness.session.prompt("first");
	await harness.session.prompt("second");
	return requests;
}

function expectAppendOnly(requests: readonly string[][]): void {
	for (const [index, request] of requests.entries()) {
		const previous = requests[index - 1] ?? [];
		expect(request.slice(0, previous.length), `request ${index + 1} keeps what request ${index} sent`).toEqual(
			previous,
		);
	}
}

const holdsNotice = (request: readonly string[] | undefined) =>
	request?.some((message) => message.includes("NOTICE")) ?? false;

describe("a message that starts no turn keeps the history append-only (senpi#9590)", () => {
	it.each([{ deliverAs: "steer" as const }, {}])(
		"reaches the next request of the running turn with %o",
		async (options) => {
			let sent = false;
			const requests = await requestsOf((pi) => {
				pi.on("tool_execution_end", () => {
					if (sent) return;
					sent = true;
					pi.sendMessage(
						{ customType: "notice", content: "NOTICE", display: true },
						{ triggerTurn: false, ...options },
					);
				});
			});

			expect(requests).toHaveLength(4);
			expectAppendOnly(requests);
			expect(requests.map(holdsNotice)).toEqual([false, true, true, true]);
		},
	);

	it("waits for the next turn when the running one makes no further request, and starts none", async () => {
		let answers = 0;
		const requests = await requestsOf((pi) => {
			pi.on("message_start", ({ message }) => {
				if (message.role !== "assistant" || ++answers !== 3) return;
				pi.sendMessage(
					{ customType: "notice", content: "NOTICE", display: true },
					{ triggerTurn: false, deliverAs: "steer" },
				);
			});
		});

		expect(requests).toHaveLength(4);
		expectAppendOnly(requests);
		expect(requests.map(holdsNotice)).toEqual([false, false, false, true]);
	});
});
