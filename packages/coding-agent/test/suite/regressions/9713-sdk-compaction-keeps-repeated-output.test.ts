import type { Context, Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	claudeCodeExecutable,
	cleanupLanes,
	lane,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";

// senpi#9713: with `compactionOwner: "sdk"` Claude Code summarizes its own copy of the conversation. senpi's messages do
// not show that, so a line pointing at an earlier copy of a cell's output could stay behind without the output.
const OUTPUT = Array.from({ length: 60 }, (_, row) => `row ${row} of the finished cell`).join("\n");
const tools = [{ name: "eval", description: "Runs a cell", parameters: Type.Object({}) }];

function carrying(heading: string) {
	return {
		content: [{ type: "text" as const, text: `${heading}\n${OUTPUT}` }],
		details: { repeatableText: [{ source: "eval cell c1", start: heading.length + 1, length: OUTPUT.length }] },
	};
}

function copies(request: WireRequest | undefined): number {
	return JSON.stringify(request?.messages).split("row 59 of the finished cell").length - 1;
}

async function peekThenNotice(compactionOwner: "senpi" | "sdk", between: string, ownerAfter = compactionOwner) {
	const { requests, send } = await lane(
		{ systemPromptMode: "full", compactionOwner },
		{ gatedMarker: "off", toolCalls: [{ id: "toolu_1", name: "mcp__custom-tools__eval", input: {} }] },
	);
	const messages: Message[] = [{ role: "user", content: "Run it", timestamp: 1 }];
	const turn = async () => {
		const context: Context = { systemPrompt: "SYSTEM", messages: [...messages], tools };
		const answer = await send(context, `repeated-output-${compactionOwner}-${ownerAfter}`);
		messages.push(answer);
		return answer;
	};
	const call = (await turn()).content.find((block) => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("the model made no tool call");
	messages.push({
		...carrying("Eval cell c1 (js) is completed."),
		role: "toolResult",
		toolCallId: call.id,
		toolName: "eval",
		isError: false,
		timestamp: 2,
	});
	await turn();
	messages.push({ role: "user", content: between, timestamp: 3 });
	await turn();
	vi.stubEnv("SENPI_CLAUDE_SDK_OAUTH_COMPACTION_OWNER", ownerAfter);
	messages.push({ ...carrying("Detached eval cell c1 (js) completed."), role: "user", timestamp: 4 });
	const last = await turn();
	expect(last.stopReason, last.errorMessage).toBe("stop");
	return requests.at(-1);
}

afterEach(() => {
	vi.unstubAllEnvs();
	return cleanupLanes();
});

describe.skipIf(claudeCodeExecutable === undefined)(
	"a cell's output after its peek, through the real Claude Code",
	() => {
		it("reaches the model again once Claude Code summarized the peek", async () => {
			expect(copies(await peekThenNotice("sdk", "/compact"))).toBe(1);
		});

		it("reaches the model again when the user hands compaction back to senpi after that", async () => {
			expect(copies(await peekThenNotice("sdk", "/compact", "senpi"))).toBe(1);
		});

		it("is sent once when senpi compacts", async () => {
			expect(copies(await peekThenNotice("senpi", "Go on"))).toBe(1);
		});
	},
);
