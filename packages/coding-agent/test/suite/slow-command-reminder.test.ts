import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import slowCommandReminderExtension, {
	SLOW_COMMAND_MS,
	SLOW_COMMAND_REMINDER_CUSTOM_TYPE,
	SLOW_COMMAND_REMINDER_INTERVAL_MS,
} from "../../src/core/extensions/builtin/slow-command-reminder/index.ts";
import type { ExtensionAPI, ExtensionContext } from "../../src/core/extensions/types.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function harness(modelId: string) {
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ customType: string; triggerTurn?: boolean; deliverAs?: string }> = [];
	slowCommandReminderExtension({
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		sendMessage: (message: { customType: string }, options: { triggerTurn?: boolean; deliverAs?: string }) =>
			sent.push({ customType: message.customType, ...options }),
	} as unknown as ExtensionAPI);
	const ctx = { model: { id: modelId } } as unknown as ExtensionContext;
	const fire = (type: string, event: object = {}) => {
		for (const handler of handlers.get(type) ?? []) handler({ type, ...event }, ctx);
	};
	let calls = 0;
	const run = (toolName: string, ms: number) => {
		const toolCallId = `call-${++calls}`;
		fire("tool_execution_start", { toolCallId, toolName });
		vi.advanceTimersByTime(ms);
		fire("tool_execution_end", { toolCallId, toolName });
	};
	return { fire, run, sent };
}

describe("slow command reminder", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it.each(["bash", "powershell", "eval"])("steers one hidden reminder after a slow %s call", (toolName) => {
		const { run, sent } = harness("claude-opus-5-6");
		run(toolName, SLOW_COMMAND_MS);
		expect(sent).toEqual([]);
		run(toolName, SLOW_COMMAND_MS + 1);
		expect(sent).toEqual([{ customType: SLOW_COMMAND_REMINDER_CUSTOM_TYPE, triggerTurn: false, deliverAs: "steer" }]);
	});

	it("repeats at most once a minute and starts over with a new session", () => {
		const { fire, run, sent } = harness("claude-opus-5-6");
		run("bash", SLOW_COMMAND_MS + 1);
		run("bash", SLOW_COMMAND_MS + 1);
		expect(sent).toHaveLength(1);
		run("bash", SLOW_COMMAND_REMINDER_INTERVAL_MS);
		expect(sent).toHaveLength(2);
		fire("session_start");
		run("bash", SLOW_COMMAND_MS + 1);
		expect(sent).toHaveLength(3);
	});

	it.each([
		["claude-opus-5-5", "bash"],
		["gpt-6.3-astra", "bash"],
		["claude-opus-5-6", "ask_user_question"],
		["claude-opus-5-6", "task"],
	])("stays quiet on %s after a slow %s call", (modelId, toolName) => {
		const { run, sent } = harness(modelId);
		run(toolName, SLOW_COMMAND_MS * 10);
		expect(sent).toEqual([]);
	});
});
