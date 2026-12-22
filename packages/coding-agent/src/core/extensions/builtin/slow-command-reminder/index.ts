// Claude Opus 5.6 can spend a long time in tests, builds and scripts. Its prompting guide ("Speed up slow commands")
// sends this text after a command that took longer than 15 seconds, at most once a minute, and leaves each copy in the
// history. Anthropic measured about 15 percent less time that way and about 8 percent from the same text in the system
// prompt, so the claude-opus-5-6 preset does not carry it (senpi#9393).
// https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands

import type { ExtensionAPI } from "../../types.ts";
import { isClaudeOpus56Model } from "../prompt-preset/matchers.ts";

export const SLOW_COMMAND_REMINDER_CUSTOM_TYPE = "slow-command:reminder";
export const SLOW_COMMAND_MS = 15_000;
export const SLOW_COMMAND_REMINDER_INTERVAL_MS = 60_000;

/** Tools that run commands or scripts; a command nested in an eval cell reports its own execution events. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "eval"]);

const SLOW_COMMAND_REMINDER = `<system-reminder>
One of your commands was slow. From now on, make slow commands finish sooner. Still run every test and check you normally would, just as often, including the slow ones. Split slow commands, such as test suites, into parts that don't depend on each other and run them at the same time in one tool call. When you write a script to check or measure something, make it finish in about a minute, unless you need a longer run to get a reliable answer. Don't save time in a way that could overload the computer, damage the user's project, or make the results less reliable. Before deleting something you didn't create, look at what it contains, and ask first if it holds anything the user didn't mention. Still ask for authorization when you normally would, and keep working if the user asked you to.
</system-reminder>`;

export default function slowCommandReminderExtension(pi: ExtensionAPI): void {
	const startedAt = new Map<string, number>();
	let lastReminderAt: number | undefined;

	pi.on("session_start", () => {
		startedAt.clear();
		lastReminderAt = undefined;
	});

	pi.on("tool_execution_start", (event) => {
		if (COMMAND_TOOLS.has(event.toolName)) startedAt.set(event.toolCallId, performance.now());
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const started = startedAt.get(event.toolCallId);
		if (started === undefined) return;
		startedAt.delete(event.toolCallId);
		const now = performance.now();
		if (now - started <= SLOW_COMMAND_MS) return;
		if (ctx.model === undefined || !isClaudeOpus56Model(ctx.model.id)) return;
		if (lastReminderAt !== undefined && now - lastReminderAt < SLOW_COMMAND_REMINDER_INTERVAL_MS) return;
		lastReminderAt = now;
		pi.sendMessage(
			{ customType: SLOW_COMMAND_REMINDER_CUSTOM_TYPE, content: SLOW_COMMAND_REMINDER, display: false },
			{ triggerTurn: false, deliverAs: "steer" },
		);
	});
}
