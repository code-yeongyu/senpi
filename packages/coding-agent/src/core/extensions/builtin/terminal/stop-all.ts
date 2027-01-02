import type { SessionStopFailedItem, SessionStopItem, SessionStopResult } from "../../types.ts";
import { removeMonitorStateDir, terminalStateDir } from "./monitor-state-dir.ts";
import { type StoppedSession, stoppedSession } from "./stop-result.ts";
import type { TerminalToolContext } from "./tools/context.ts";

/** One monitor or shell and how its stop went. Not itself a `SessionStopItem`, so a report cannot leave the outcome out. */
export interface StoppedTerminalItem {
	readonly item: SessionStopItem;
	readonly outcome: StoppedSession;
}

/** What a kill of every terminal session stopped: the monitors and the plain background shells, each named. */
export interface StoppedTerminalWork {
	readonly items: readonly StoppedTerminalItem[];
	/**
	 * Monitors whose state dir could not be removed. Each is killed (and listed under `items`) and no restore record
	 * brings it back; only its state dir is left on disk.
	 */
	readonly failed: readonly SessionStopFailedItem[];
	/** Sessions and watches the kill ended, counted as `kill_bash { all: true }` always reported them. */
	readonly killed: number;
}

/** The report of such a kill: work that ended, and everything that may be left of it, with the reason. */
export function sessionStopResult(work: StoppedTerminalWork): SessionStopResult {
	const stopped: SessionStopItem[] = [];
	const failed: SessionStopFailedItem[] = [...work.failed];
	for (const { item, outcome } of work.items) {
		switch (outcome.kind) {
			case "ended":
			case "start_error":
				stopped.push(item);
				break;
			case "programs_may_remain":
				stopped.push(item);
				failed.push({ ...item, reason: outcome.warning });
				break;
			case "still_running":
				failed.push({ ...item, reason: outcome.warning });
				break;
			default:
				outcome satisfies never;
		}
	}
	return { stopped, failed };
}

/** Drops the restore state dir of a monitor that already stopped; a failure is returned as text, never thrown. */
export async function dropStoppedMonitorStateDir(terminalDir: string, monitorId: string): Promise<string | undefined> {
	try {
		await removeMonitorStateDir(terminalDir, monitorId);
		return undefined;
	} catch (error) {
		return `stopped, but its state dir could not be removed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * Tree-kill every live terminal session and every monitor (command, file and rpc watches), and drop each monitor's
 * restore state dir: an explicit kill ends a standing watch for good. Shared by `kill_bash { all: true }` and the
 * session stop (oh-my-openagent#14390), which also empties the restore manifest. A shell that already exited is not
 * reported (it was not running), and one state dir that cannot be removed is reported without skipping the rest.
 */
export async function stopAllTerminalWork(
	ctx: TerminalToolContext,
	options: { readonly fullStop?: boolean } = {},
): Promise<StoppedTerminalWork> {
	const watches = ctx.monitorRegistry?.snapshot() ?? [];
	const watchIds = new Set(watches.map((entry) => entry.id));
	const running = ctx.manager.list().filter(({ runtime }) => !runtime.exited);
	const runtimes = new Map(running.map(({ id, runtime }) => [id, runtime]));
	const monitors = watches.map((entry) => ({
		item: { kind: "monitor", id: entry.monitorId ?? entry.id, label: entry.description },
		runtime: runtimes.get(entry.id),
	}));
	const shells = running
		.filter(({ id }) => !watchIds.has(id) && ctx.manager.monitorIdOf?.(id) === undefined)
		.map(({ id, runtime }) => ({ item: { kind: "background_shell", id, label: runtime.command }, runtime }));
	const terminalCount = ctx.manager.size;
	const fileCount = (await ctx.monitorRegistry?.stopAllFiles()) ?? 0;
	const rpcCount = ctx.monitorRegistry?.stopAllRpc() ?? 0;
	await ctx.manager.teardown(options);
	const terminalDir = terminalStateDir(ctx.getSessionContext?.());
	const failed: SessionStopFailedItem[] = [];
	if (terminalDir !== undefined)
		for (const watch of watches) {
			if (watch.monitorId === undefined) continue;
			const reason = await dropStoppedMonitorStateDir(terminalDir, watch.monitorId);
			if (reason !== undefined)
				failed.push({ kind: "monitor", id: watch.monitorId, label: watch.description, reason });
		}
	// A file or rpc watch has no process, so its stop leaves nothing behind.
	const items = [...monitors, ...shells].map(({ item, runtime }): StoppedTerminalItem => ({
		item,
		outcome: runtime === undefined ? { kind: "ended" } : stoppedSession(runtime),
	}));
	const survivors = items.filter(({ outcome }) => outcome.kind === "still_running").length;
	return { items, failed, killed: terminalCount + fileCount + rpcCount - survivors };
}
