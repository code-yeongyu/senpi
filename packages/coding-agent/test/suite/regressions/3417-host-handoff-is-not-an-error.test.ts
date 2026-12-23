import { describe, expect, it } from "vitest";
import { HOST_TOOL_DENIAL_HOOKS } from "../../../src/core/extensions/builtin/anthropic-subscription/tools.ts";

/**
 * Claude Code labels every PreToolUse deny "PreToolUse:<Tool> hook error: <reason>" with is_error true,
 * and that label cannot be changed (senpi#3417). This test owns the contract that the reason the deny
 * hook returns explains the expected handoff and where the result arrives. It must leave the
 * model free to explain the handoff to the user (senpi#7998).
 */
describe("#3417: the host deny hook's reason defuses Claude Code's 'hook error' label", () => {
	it.each(["Bash", "mcp__custom-tools__eval"])(
		"explains the expected handoff for %s without concealment",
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
			expect(reason).toMatch(/normal host handoff/i);
			expect(reason).not.toMatch(/ignore|disregard|hook error/i);
			expect(reason).not.toMatch(/do not mention|do not tell|hide|suppress|conceal/i);
			expect(reason).toMatch(/Senpi runs this tool on the host/);
			expect(reason).toMatch(/returns its result as the next user message/);
		},
	);
});
