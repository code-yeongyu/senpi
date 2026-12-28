import { survivingForegroundCommands } from "../../../session-spawn-attestation.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../stop-resume-directive.ts";
import type { ContextEvent, ContextEventResult, ExtensionContext } from "../../types.ts";
import { sanitizeTerminalOutput } from "./output-format.ts";

/** Project live PIDs into the request, never into history where a later turn could act on a recycled PID. */
export async function warnAboutForegroundCommands(
	event: ContextEvent,
	ctx: ExtensionContext,
): Promise<ContextEventResult | undefined> {
	if (event.source === "projection") return;
	const index = event.messages.findLastIndex(
		(message) =>
			message.role === "assistant" || (message.role === "custom" && message.customType === STOP_RESUME_CUSTOM_TYPE),
	);
	const notice = event.messages[index];
	if (notice?.role !== "custom") return;
	const { details } = notice;
	if (!details || typeof details !== "object" || !("resumeCause" in details) || details.resumeCause !== "interrupted")
		return;
	const commands = await survivingForegroundCommands(ctx.sessionManager.getSessionId());
	if (commands.length === 0) return;
	const text = commands
		.map(({ pid, processGroupId, command }) => {
			const label = JSON.stringify(sanitizeTerminalOutput(command)).replaceAll("<", "\\u003c");
			return `Bash started in the foreground is STILL RUNNING (pid ${pid}, group ${processGroupId}): ${label}. Do not repeat it. Only if authorized to stop it, recheck the process and group first, then use kill -TERM -- -${processGroupId}.`;
		})
		.join("\n");
	const content =
		typeof notice.content === "string"
			? `${notice.content}\n${text}`
			: [...notice.content, { type: "text" as const, text }];
	return { messages: event.messages.with(index, { ...notice, content }) };
}
