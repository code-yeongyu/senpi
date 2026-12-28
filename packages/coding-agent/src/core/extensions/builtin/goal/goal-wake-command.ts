import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import {
	formatGoalWakeStatus,
	GOAL_WAKE_USAGE,
	type GoalWakeMode,
	type GoalWakeState,
	parseGoalWakeCommand,
} from "./goal-wake.ts";

const LANES_ENABLED_NOTICE =
	"Goal wake mode: lanes (this session). While child lanes are live, periodic Goal monitor turns are paused; lane deliveries still wake the goal. Prompt cache may expire, so the next resume can cost more.";
const DEFAULT_ENABLED_NOTICE =
	"Goal wake mode: default (this session). Periodic Goal monitor turns follow the configured backstop again.";

export type GoalWakeCommandDeps = {
	readonly syncMode: (ctx: ExtensionContext) => Promise<GoalWakeMode>;
	readonly setMode: (ctx: ExtensionContext, mode: GoalWakeMode) => Promise<void>;
	readonly snapshot: (ctx: ExtensionContext) => Promise<GoalWakeState>;
};

export function registerGoalWakeCommand(pi: ExtensionAPI, deps: GoalWakeCommandDeps): void {
	pi.registerCommand("goal-wake", {
		description: "Pause periodic Goal monitor turns while task lanes run (session-scoped)",
		handler: async (rawArgs, ctx) => {
			try {
				const command = parseGoalWakeCommand(rawArgs);
				switch (command.kind) {
					case "help": {
						ctx.ui.notify(GOAL_WAKE_USAGE, "warning");
						return;
					}
					case "show": {
						await deps.syncMode(ctx);
						ctx.ui.notify(formatGoalWakeStatus(await deps.snapshot(ctx)), "info");
						return;
					}
					case "set": {
						const previous = await deps.syncMode(ctx);
						if (previous === command.mode) {
							ctx.ui.notify(
								`Goal wake mode is already ${command.mode}.\n${formatGoalWakeStatus(await deps.snapshot(ctx))}`,
								"info",
							);
							return;
						}
						await deps.setMode(ctx, command.mode);
						ctx.ui.notify(command.mode === "lanes" ? LANES_ENABLED_NOTICE : DEFAULT_ENABLED_NOTICE, "info");
						return;
					}
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
