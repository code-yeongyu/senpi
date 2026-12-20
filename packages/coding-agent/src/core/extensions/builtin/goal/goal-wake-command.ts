import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import {
	formatGoalWakeStatus,
	GOAL_WAKE_USAGE,
	type GoalWakeMode,
	type GoalWakePreference,
	type GoalWakeState,
	type ParsedGoalWakeCommand,
	parseGoalWakeCommand,
} from "./goal-wake.ts";

const LANES_ENABLED_NOTICE =
	"Goal wake mode: lanes (this session). While child lanes are live, periodic Goal monitor turns are paused; lane deliveries still wake the goal. Prompt cache may expire, so the next resume can cost more.";
const DEFAULT_ENABLED_NOTICE =
	"Goal wake mode: default (this session). Periodic Goal monitor turns follow the configured backstop again.";
const CACHE_EXPIRY_WARNING =
	"Prompt cache may expire before the next periodic check, so the next resume can cost more.";

export interface GoalWakePreferenceUpdate {
	readonly mode?: GoalWakeMode;
	/** A number sets the session interval in seconds; `null` clears it; omitted leaves it unchanged. */
	readonly backstopSeconds?: number | null;
}

export type GoalWakeCommandDeps = {
	readonly sync: (ctx: ExtensionContext) => Promise<GoalWakePreference>;
	readonly set: (ctx: ExtensionContext, update: GoalWakePreferenceUpdate) => Promise<void>;
	readonly snapshot: (ctx: ExtensionContext) => Promise<GoalWakeState>;
};

function exceedsPromptCacheSafeWait(minutes: number, ctx: ExtensionContext): boolean {
	const safeWaitSeconds = ctx.getPromptCacheSafeWaitSeconds?.();
	return (
		typeof safeWaitSeconds === "number" &&
		Number.isFinite(safeWaitSeconds) &&
		safeWaitSeconds > 0 &&
		minutes * 60 > safeWaitSeconds
	);
}

function buildSetNotice(
	command: Extract<ParsedGoalWakeCommand, { kind: "set" }>,
	modeChanged: boolean,
	intervalChanged: boolean,
	ctx: ExtensionContext,
): string {
	const parts: string[] = [];
	if (command.mode !== undefined) {
		parts.push(
			modeChanged
				? command.mode === "lanes"
					? "Goal wake mode: lanes (this session). While child lanes are live, periodic Goal monitor turns are paused; lane deliveries still wake the goal."
					: "Goal wake mode: default (this session). Periodic Goal monitor turns follow the session backstop again."
				: `Goal wake mode remains ${command.mode} (this session).`,
		);
	}
	if (command.minutes !== undefined) {
		parts.push(
			intervalChanged
				? `Backstop interval set to ${command.minutes}m (this session).`
				: `Backstop interval remains ${command.minutes}m (this session).`,
		);
	}
	let notice = parts.join(" ");
	const warnsCache =
		(command.mode === "lanes" && modeChanged) ||
		(command.minutes !== undefined && intervalChanged && exceedsPromptCacheSafeWait(command.minutes, ctx));
	if (warnsCache) {
		notice +=
			command.mode === "lanes" && modeChanged
				? " Prompt cache may expire, so the next resume can cost more."
				: ` ${CACHE_EXPIRY_WARNING}`;
	}
	return notice;
}

export function registerGoalWakeCommand(pi: ExtensionAPI, deps: GoalWakeCommandDeps): void {
	pi.registerCommand("goal-wake", {
		description: "Set this session's Goal monitor backstop and lane parking (session-scoped)",
		handler: async (rawArgs, ctx) => {
			try {
				const command = parseGoalWakeCommand(rawArgs);
				switch (command.kind) {
					case "help": {
						ctx.ui.notify(GOAL_WAKE_USAGE, "warning");
						return;
					}
					case "show": {
						await deps.sync(ctx);
						ctx.ui.notify(formatGoalWakeStatus(await deps.snapshot(ctx)), "info");
						return;
					}
					case "reset": {
						const previous = await deps.sync(ctx);
						if (previous.backstopSeconds === undefined) {
							ctx.ui.notify(
								`Goal wake backstop interval is already configured/default (this session). Mode remains ${previous.mode}.`,
								"info",
							);
							return;
						}
						await deps.set(ctx, { backstopSeconds: null });
						ctx.ui.notify(
							`Goal wake backstop interval reset (this session); configured/default timing applies again. Mode remains ${previous.mode}.`,
							"info",
						);
						return;
					}
					case "set": {
						const previous = await deps.sync(ctx);
						const modeChanged = command.mode !== undefined && command.mode !== previous.mode;
						const intervalChanged =
							command.minutes !== undefined && command.minutes * 60 !== previous.backstopSeconds;
						if (!modeChanged && !intervalChanged) {
							const already =
								command.mode !== undefined && command.minutes !== undefined
									? `Goal wake mode is already ${command.mode} and backstop interval is already ${command.minutes}m (this session).`
									: command.mode !== undefined
										? `Goal wake mode is already ${command.mode}.`
										: `Goal wake backstop interval is already ${command.minutes}m (this session).`;
							ctx.ui.notify(`${already}\n${formatGoalWakeStatus(await deps.snapshot(ctx))}`, "info");
							return;
						}
						if (command.mode !== undefined && command.minutes === undefined) {
							await deps.set(ctx, { mode: command.mode });
							ctx.ui.notify(command.mode === "lanes" ? LANES_ENABLED_NOTICE : DEFAULT_ENABLED_NOTICE, "info");
							return;
						}
						const update: GoalWakePreferenceUpdate = {
							...(command.mode !== undefined ? { mode: command.mode } : {}),
							...(command.minutes !== undefined ? { backstopSeconds: command.minutes * 60 } : {}),
						};
						await deps.set(ctx, update);
						ctx.ui.notify(buildSetNotice(command, modeChanged, intervalChanged, ctx), "info");
						return;
					}
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
