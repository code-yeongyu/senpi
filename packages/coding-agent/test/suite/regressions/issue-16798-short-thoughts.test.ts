import { type AssistantMessage, fauxAssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test } from "vitest";
import { AssistantMessageComponent } from "../../../src/modes/interactive/components/assistant-message.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { explorationSurface, invoke, runTool } from "../exploration-surface-harness.ts";

beforeAll(() => {
	initTheme("dark");
});

function lines(component: AssistantMessageComponent): string[] {
	return component
		.render(80)
		.map((line) => stripAnsi(line).trim())
		.filter(Boolean);
}

// oh-my-openagent#16798: each tool step starts a separate assistant message.
test("short thoughts keep their bodies without a duration row on live updates and replay", async () => {
	const live = await explorationSurface(false);
	const replay = await explorationSurface(false);
	try {
		const history: (AssistantMessage | ToolResultMessage)[] = [];
		for (const [id, duration] of [
			["first", 5],
			["second", 8],
		] as const) {
			const thought = { type: "thinking", thinking: `Check ${id}`, startedAt: 0 } as const;
			const call = { type: "toolCall", id, name: "read", arguments: { path: id } } as const;
			const message: AssistantMessage = {
				...fauxAssistantMessage(""),
				stopReason: "toolUse",
				content: [{ ...thought, endedAt: duration }, call],
			};
			history.push(structuredClone(message), {
				role: "toolResult",
				toolCallId: id,
				toolName: call.name,
				content: [{ type: "text", text: `${id} result` }],
				isError: false,
				timestamp: 0,
			});
			await live.event({ type: "message_start", message: { ...message, content: [thought] } });
			await live.event({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: call, partial: message },
			});
			await live.event({ type: "message_end", message });
			await runTool(live, { id, toolName: call.name, args: call.arguments, output: `${id} result` });
		}
		const answer = fauxAssistantMessage("Final answer.");
		await live.event({ type: "message_start", message: answer });
		await live.event({ type: "message_end", message: answer });
		invoke(replay.mode, "renderSessionItems", [...history, answer]);
		for (const width of [80, 120]) {
			const text = live.text(width);
			expect(replay.text(width)).toBe(text);
			expect(text).toMatch(/Check first.*Read first.*Check second.*Read second.*Final answer\./s);
			expect(text).not.toMatch(/Thought:|Thinking\.\.\./);
		}
	} finally {
		live.cleanup();
		replay.cleanup();
	}
});

test("a short interruption leaves a single Markdown answer without changing the transcript", () => {
	const message: AssistantMessage = {
		...fauxAssistantMessage(""),
		content: [
			{ type: "text", text: "**Final " },
			{ type: "thinking", thinking: "Check", startedAt: 1, endedAt: 1 },
			{ type: "text", text: "an" },
			{ type: "thinking", thinking: "Confirm", startedAt: 2, endedAt: 1001 },
			{ type: "text", text: "swer.**" },
		],
	};
	const original = structuredClone(message);
	const component = new AssistantMessageComponent(message);
	expect(lines(component)).toEqual(["Check", "Confirm", "Final answer."]);
	component.setHideThinkingBlock(true);
	expect(lines(component).at(-1)).toBe("Final answer.");
	expect(lines(component).join(" ")).not.toMatch(/Check|Confirm/);
	expect(message).toEqual(original);
});

test("adjacent blocks spanning exactly one second keep one heading and their position", () => {
	const component = new AssistantMessageComponent({
		...fauxAssistantMessage(""),
		content: [
			{ type: "text", text: "Before" },
			{ type: "thinking", thinking: "Part A", startedAt: 0, endedAt: 500 },
			{ type: "thinking", thinking: "Part B", startedAt: 500, endedAt: 1000 },
			{ type: "text", text: "After" },
		],
	});
	expect(lines(component)).toEqual(["Before", "Thought: 1.0s", "Part A", "Part B", "After"]);
});
