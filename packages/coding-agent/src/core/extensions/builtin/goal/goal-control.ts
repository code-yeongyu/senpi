import type { ReadonlySessionManager } from "../../../session-manager.ts";
import type { ExtensionGoal, ExtensionGoalControl, ExtensionGoalStatus } from "../../types.ts";
import { GoalNotFoundError } from "./errors.ts";
import { readGoal } from "./store.ts";
import { goalStoreRef } from "./store-ref.ts";
import type { Goal } from "./types.ts";

export type GoalStatusSetter = (status: ExtensionGoalStatus, reason: string | undefined) => Promise<Goal>;

/** The live goal extension of each session: a status change has to reach its timers and footer, not only the store. */
const setters = new WeakMap<ReadonlySessionManager, GoalStatusSetter>();

export function registerGoalStatusSetter(session: ReadonlySessionManager, setter: GoalStatusSetter): () => void {
	setters.set(session, setter);
	return () => {
		if (setters.get(session) === setter) setters.delete(session);
	};
}

/** `ctx.goal`: the goal other extensions may read and pause or resume (oh-my-openagent#17988). */
export function goalControl(session: ReadonlySessionManager, cwd: string): ExtensionGoalControl {
	return {
		async read() {
			const goal = await readGoal(goalStoreRef(session, cwd));
			return goal === null ? null : visibleGoal(goal);
		},
		async setStatus(status, options) {
			if (status !== "active" && status !== "paused")
				throw new TypeError(`goal status must be "active" or "paused", got ${JSON.stringify(status)}`);
			const setter = setters.get(session);
			if (setter === undefined) throw new GoalNotFoundError("cannot update goal: this session has no goal support");
			return visibleGoal(await setter(status, options?.reason?.trim() || undefined));
		},
	};
}

function visibleGoal(goal: Goal): ExtensionGoal {
	return {
		id: goal.id,
		objective: goal.objective,
		status: goal.status,
		tokensUsed: goal.tokensUsed,
		timeUsedSeconds: goal.timeUsedSeconds,
		...(goal.tokenBudget === undefined ? {} : { tokenBudget: goal.tokenBudget }),
	};
}
