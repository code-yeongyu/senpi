import type { Context, Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_ANTHROPIC_CACHE_BREAKPOINTS } from "../../../../ai/src/api/anthropic-cache-breakpoints.ts";
import {
	assistant,
	breakpointsWithGatedMarker,
	claudeCodeExecutable,
	cleanupLanes,
	gatedMarkerTarget,
	lane as laneAgainstFakeApi,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";

// senpi#8628: the real Claude Code binary against a local fake Messages endpoint that records each request body.
// Every recorded request is counted with Claude Code's gated marker added, as an account with the flag sends it.

function firstTurnAfterInjectedContext(): Context {
	const messages: Message[] = [];
	for (let index = 0; index < 20; index++)
		messages.push({ role: "user", content: `injected context ${index}`, timestamp: index + 1 });
	messages.push({ role: "user", content: "FIRST QUESTION", timestamp: 100 });
	return { systemPrompt: "SYSTEM", messages };
}

function toolTurn(): Message[] {
	return [
		{ role: "user", content: "U1", timestamp: 1 },
		assistant(
			[
				{ type: "text", text: "A1" },
				{ type: "toolCall", id: "toolu_1", name: "read", arguments: {} },
			],
			2,
		),
		{
			role: "toolResult",
			toolCallId: "toolu_1",
			toolName: "read",
			content: [{ type: "text", text: "TR1" }],
			isError: false,
			timestamp: 3,
		},
	];
}

async function lane(provider: Record<string, unknown>) {
	const { requests, send } = await laneAgainstFakeApi(provider);
	const turn = async (context: Context, sessionId: string) => {
		const result = await send(context, sessionId);
		expect(result.errorMessage).toBeUndefined();
		return result;
	};
	return { requests, turn };
}

afterEach(cleanupLanes);

describe.runIf(claudeCodeExecutable !== undefined)(
	"senpi#8628: Claude Code requests stay within four cache breakpoints",
	() => {
		it.each([
			["one-shot", { resumeMode: "off" }],
			["resident", {}],
		])("%s lane: a first turn after injected context messages", async (laneName, provider) => {
			const { requests, turn } = await lane(provider);

			await turn(firstTurnAfterInjectedContext(), `first-turn-${laneName}`);

			expect(requests.length).toBeGreaterThan(0);
			for (const request of requests)
				expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
		});

		it("one-shot lane: a turn continued after tool results", async () => {
			const { requests, turn } = await lane({ resumeMode: "off" });

			await turn({ systemPrompt: "SYSTEM", messages: toolTurn() }, "continue-turn");

			for (const request of requests)
				expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
		});

		it("resident lane: the turn after a seeded first turn", async () => {
			const { requests, turn } = await lane({});
			const context = firstTurnAfterInjectedContext();
			const answer = await turn(context, "resident-follow-up");

			await turn(
				{
					...context,
					messages: [...context.messages, answer, { role: "user", content: "SECOND", timestamp: 200 }],
				},
				"resident-follow-up",
			);

			expect(requests).toHaveLength(2);
			for (const request of requests)
				expect(breakpointsWithGatedMarker(request)).toBeLessThanOrEqual(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
		});

		it("one-shot lane: a history ending on an answer keeps senpi's breakpoint where Claude Code's own lands", async () => {
			const { requests, turn } = await lane({ resumeMode: "off" });
			const messages: Message[] = [
				...toolTurn(),
				assistant([{ type: "text", text: "A2" }], 4),
				{ role: "user", content: "U2", timestamp: 5 },
			];

			await turn({ systemPrompt: "SYSTEM", messages }, "answer-tail");

			const request = requests[0] as WireRequest;
			expect(gatedMarkerTarget(request)).toEqual({
				type: "text",
				text: "A2",
				cache_control: { type: "ephemeral", ttl: "1h" },
			});
			expect(breakpointsWithGatedMarker(request)).toBe(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
		});
	},
);
