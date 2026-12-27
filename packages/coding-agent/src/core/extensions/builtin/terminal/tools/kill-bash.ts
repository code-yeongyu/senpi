import { type Static, Type } from "typebox";
import { terminalStateDir } from "../monitor-state-dir.ts";
import { TERMINAL_KILL_TOOL } from "../shared.ts";
import { dropStoppedMonitorStateDir, sessionStopResult, stopAllTerminalWork } from "../stop-all.ts";
import {
	errorResult,
	resolveTerminalId,
	type TerminalToolContext,
	type TerminalToolResult,
	textResult,
} from "./context.ts";

const killBashSchema = Type.Object({
	bash_id: Type.Optional(Type.String({ description: "Session id to tree-kill." })),
	all: Type.Optional(Type.Boolean({ description: "Tree-kill every live background session." })),
});

export type KillBashInput = Static<typeof killBashSchema>;

export function createKillBashTool(ctx: TerminalToolContext) {
	return {
		name: TERMINAL_KILL_TOOL,
		label: "kill_bash",
		description: "Terminate a background bash session (or all of them) and its process tree cleanly.",
		promptSnippet: "Tree-kill a background bash session (or all) with no orphans",
		parameters: killBashSchema,
		async execute(_toolCallId: string, input: KillBashInput, _signal?: AbortSignal): Promise<TerminalToolResult> {
			// An explicit kill ends a standing watch for good, so its restore state dir goes with it.
			// A process death does NOT come through here and keeps the dir for the next restore.
			const terminalDir = terminalStateDir(ctx.getSessionContext?.());
			const killedResult = async (killed: string, monitorId: string | undefined): Promise<TerminalToolResult> => {
				if (terminalDir === undefined || monitorId === undefined) return textResult(killed);
				const leftover = await dropStoppedMonitorStateDir(terminalDir, monitorId);
				return textResult(leftover === undefined ? killed : `${killed}\n- ${monitorId}: ${leftover}`);
			};
			if (input.all) {
				const work = await stopAllTerminalWork(ctx);
				const { failed } = sessionStopResult(work);
				const leftovers = failed.map((item) => `- ${item.id}: ${item.reason}`);
				return textResult([`Killed ${work.killed} session(s).`, ...leftovers].join("\n"));
			}
			if (!input.bash_id) return errorResult("Provide `bash_id` or set `all:true`.");
			const sessionId = resolveTerminalId(ctx.manager, input.bash_id);
			const monitorId = input.bash_id.startsWith("mon_") ? input.bash_id : ctx.manager.monitorIdOf?.(sessionId);
			if ((await ctx.monitorRegistry?.stopFile(sessionId)) || ctx.monitorRegistry?.stopRpc(sessionId)) {
				return killedResult(`Killed ${input.bash_id}.`, monitorId);
			}
			const stopped = await ctx.manager.stop(sessionId);
			switch (stopped.kind) {
				case "not_found":
					return errorResult(`No terminal session found with id: ${input.bash_id}`);
				case "still_running":
					return errorResult(`Could not confirm that ${input.bash_id} ended: ${stopped.warning}`);
				case "programs_may_remain":
					return killedResult(`Killed ${input.bash_id}. ${stopped.warning}`, monitorId);
				case "start_error":
					return killedResult(`Nothing to kill in ${input.bash_id}: ${stopped.message}`, monitorId);
				case "ended":
					return killedResult(`Killed ${input.bash_id}.`, monitorId);
			}
		},
	};
}
