import { type Static, Type } from "typebox";
import { terminalStateDir } from "../monitor-state-dir.ts";
import type { TerminalRuntimeSession } from "../runtime-session.ts";
import { TERMINAL_KILL_TOOL } from "../shared.ts";
import { dropStoppedMonitorStateDir, stopAllTerminalWork } from "../stop-all.ts";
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

/** What the model needs to look for the programs itself; senpi does not know which ones they are (senpi#9454). */
export function programsMayRemainText(
	runtime: TerminalRuntimeSession,
	shell: "was ended" | "had already ended",
): string {
	return `Programs it started may still be running: its shell (process id ${runtime.session.pid}) ${shell}, but senpi could not look for the programs that shell started, or could not end them (${runtime.programsMayRemain}). The command was: ${runtime.requestedCommand}`;
}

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
				const { killed, failed, programsMayRemain } = await stopAllTerminalWork(ctx);
				const leftovers = failed.map((item) => `- ${item.id}: ${item.reason}`);
				const doubts = programsMayRemain.map(
					({ id, runtime }) => `- ${id}: ${programsMayRemainText(runtime, "was ended")}`,
				);
				return textResult([`Killed ${killed} session(s).`, ...leftovers, ...doubts].join("\n"));
			}
			if (!input.bash_id) return errorResult("Provide `bash_id` or set `all:true`.");
			const sessionId = resolveTerminalId(ctx.manager, input.bash_id);
			const monitorId = input.bash_id.startsWith("mon_") ? input.bash_id : ctx.manager.monitorIdOf?.(sessionId);
			if ((await ctx.monitorRegistry?.stopFile(sessionId)) || ctx.monitorRegistry?.stopRpc(sessionId)) {
				return killedResult(`Killed ${input.bash_id}.`, monitorId);
			}
			const runtime = ctx.manager.get(sessionId);
			if (!runtime) return errorResult(`No terminal session found with id: ${input.bash_id}`);
			const shell = runtime.exited ? "had already ended" : "was ended";
			await ctx.manager.stop(sessionId);
			if (!runtime.exited)
				return errorResult(
					`Could not confirm that ${input.bash_id} ended: its shell (process id ${runtime.session.pid}) did not report an exit after a forced stop.`,
				);
			const killed = `Killed ${input.bash_id}.`;
			return killedResult(
				runtime.programsMayRemain ? `${killed} ${programsMayRemainText(runtime, shell)}` : killed,
				monitorId,
			);
		},
	};
}
