import { survivingForegroundCommands } from "../../../session-spawn-attestation.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../stop-resume-directive.ts";
import type { ContextEvent, ContextEventResult, ExtensionContext } from "../../types.ts";
import { sanitizeTerminalOutput } from "./output-format.ts";

const isInterruptedNotice = (message: ContextEvent["messages"][number]): boolean =>
	message.role === "custom" &&
	message.customType === STOP_RESUME_CUSTOM_TYPE &&
	typeof message.details === "object" &&
	message.details !== null &&
	"resumeCause" in message.details &&
	message.details.resumeCause === "interrupted";

/** Project live PIDs into the request, never into history where a later turn could act on a recycled PID. */
export async function warnAboutForegroundCommands(
	event: ContextEvent,
	ctx: ExtensionContext,
): Promise<ContextEventResult | undefined> {
	if (event.source === "projection") return;
	if (!event.messages.some(isInterruptedNotice)) return;
	const commands = await survivingForegroundCommands(ctx.sessionManager.getSessionId());
	if (commands.length === 0) return;
	const lines = commands
		.map(({ pid, processGroupId, command }) => {
			const label = JSON.stringify(sanitizeTerminalOutput(command)).replaceAll("<", "\\u003c");
			return `Bash started in the foreground is STILL RUNNING (pid ${pid}, group ${processGroupId}): ${label}. Do not repeat it. Only if authorized to stop it, recheck the process and group first, then use kill -TERM -- -${processGroupId}.`;
		})
		.join("\n");
	// A message of its own: replacing the notice would lose its entry id, which remote-compaction replay matches on.
	const reminder = {
		role: "custom" as const,
		customType: STOP_RESUME_CUSTOM_TYPE,
		content: `<system-reminder>\n${lines}\n</system-reminder>`,
		display: false,
		timestamp: Date.now(),
	};
	return { messages: [...event.messages, reminder] };
}
