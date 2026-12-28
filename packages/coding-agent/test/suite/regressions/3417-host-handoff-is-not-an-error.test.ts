import type { Context, Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_TOOL_HANDOFF_NOTE } from "../../../src/core/extensions/builtin/anthropic-subscription/system-prompt.ts";
import {
	HOST_TOOL_DENIAL_HOOKS,
	TOOL_EXECUTION_DENIED_MESSAGE,
} from "../../../src/core/extensions/builtin/anthropic-subscription/tools.ts";
import {
	blocks,
	claudeCodeExecutable,
	cleanupLanes,
	lane,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";

/**
 * Claude Code labels every PreToolUse deny "PreToolUse:<Tool> hook error: <reason>" with is_error true,
 * and that label cannot be changed (senpi#3417). The reason marks the handoff on every call; the system
 * prompt explains it once. Both must leave the model free to explain the handoff to the user (senpi#7998).
 */
describe("#3417: the host deny hook's reason defuses Claude Code's 'hook error' label", () => {
	it.each(["Bash", "mcp__custom-tools__eval"])(
		"marks the expected handoff for %s without concealment",
		async (name) => {
			const hook = HOST_TOOL_DENIAL_HOOKS.PreToolUse?.[0]?.hooks?.[0];
			if (!hook) throw new Error("the host deny hook is missing");

			const output = (await hook(
				{ hook_event_name: "PreToolUse", tool_name: name, tool_input: {} } as never,
				"toolu_bash",
				{ signal: new AbortController().signal },
			)) as {
				continue?: boolean;
				hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
			};

			const reason = output.hookSpecificOutput?.permissionDecisionReason ?? "";
			expect(output.continue).toBe(false);
			expect(output.hookSpecificOutput?.permissionDecision).toBe("deny");
			expect(reason).toMatch(/^Not an error\b/);
			for (const text of [reason, HOST_TOOL_HANDOFF_NOTE]) {
				expect(text).not.toMatch(/ignore|disregard/i);
				expect(text).not.toMatch(/do not mention|do not tell|hide|suppress|conceal/i);
			}
		},
	);
});

afterEach(cleanupLanes);

describe.runIf(claudeCodeExecutable !== undefined)("the handoff text Claude Code sends", () => {
	it.each(["full", "preset-append"])("carries the reason once per call and its meaning once (%s)", async (mode) => {
		const calls = [1, 2].map((n) => ({ id: `toolu_${n}`, name: "mcp__custom-tools__a_tool", input: {} }));
		const { requests, send } = await lane({ systemPromptMode: mode }, { gatedMarker: "off", toolCalls: calls });
		const tools = [{ name: "a_tool", description: "A tool", parameters: Type.Object({}) }];
		const messages: Message[] = [{ role: "user", content: "U1", timestamp: 1 }];
		const context = (): Context => ({ systemPrompt: "SYSTEM", messages: [...messages], tools });
		for (const call of calls) {
			const answer = await send(context(), `handoff-text-${mode}`);
			expect(answer.stopReason).toBe("toolUse");
			messages.push(answer, {
				role: "toolResult",
				toolCallId: call.id,
				toolName: "a_tool",
				content: [{ type: "text", text: `RESULT ${call.id}` }],
				isError: false,
				timestamp: messages.length + 1,
			});
		}
		await send(context(), `handoff-text-${mode}`);

		const last = requests.at(-1) as WireRequest;
		const sent = JSON.stringify(last.messages);
		const occurrences = (text: string, part: string) => text.split(part).length - 1;
		expect(occurrences(sent, "hook stopped continuation")).toBe(calls.length);
		expect(occurrences(sent, TOOL_EXECUTION_DENIED_MESSAGE)).toBe(calls.length);
		expect(occurrences(JSON.stringify(last.system), JSON.stringify(HOST_TOOL_HANDOFF_NOTE).slice(1, -1))).toBe(1);
		const results = last.messages.flatMap((message) => blocks(message).map((block) => block.text ?? ""));
		for (const call of calls) expect(results.join("\n")).toContain(`RESULT ${call.id}`);
	});
});
