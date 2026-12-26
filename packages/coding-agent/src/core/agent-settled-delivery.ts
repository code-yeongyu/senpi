export type DeferredTurnDisposition = "started" | "delegated" | "finished-without-start";

export class DeferredTurnClaim {
	readonly disposition: Promise<DeferredTurnDisposition>;
	#resolve: ((disposition: DeferredTurnDisposition) => void) | undefined;

	constructor() {
		this.disposition = new Promise((resolve) => {
			this.#resolve = resolve;
		});
	}

	resolve(disposition: DeferredTurnDisposition): void {
		const resolve = this.#resolve;
		if (!resolve) return;
		this.#resolve = undefined;
		resolve(disposition);
	}
}

export type DeferredAgentSettledAction = () => void;

/** Whether a custom message asks for a turn. A person's stop drops only those: any other one is still delivered. */
export function asksForTurn(
	options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } | undefined,
): boolean {
	return options?.triggerTurn === true && options.deliverAs !== "nextTurn";
}

export interface DeferredAgentSettledBatch {
	actions: DeferredAgentSettledAction[];
	turnClaims: DeferredTurnClaim[];
}

export class AgentSettledDelivery {
	#generation: number | undefined;
	#actions: DeferredAgentSettledAction[] = [];
	#turnActions = new Set<DeferredAgentSettledAction>();
	#turnClaims: DeferredTurnClaim[] = [];

	/** True while `agent_settled` handlers run: a turn they trigger is deferred until the window closes. */
	get active(): boolean {
		return this.#generation !== undefined;
	}

	begin(userAbortGeneration: number): void {
		this.#reset();
		this.#generation = userAbortGeneration;
	}

	defer(action: DeferredAgentSettledAction): boolean {
		if (this.#generation === undefined) return false;
		this.#actions.push(action);
		return true;
	}

	deferTriggerTurn(action: (claim: DeferredTurnClaim) => void): boolean {
		if (this.#generation === undefined) return false;
		const claim = new DeferredTurnClaim();
		this.#turnClaims.push(claim);
		const start = () => action(claim);
		this.#turnActions.add(start);
		this.#actions.push(start);
		return true;
	}

	/** The deferred actions, in order. When a person stopped the session meanwhile, the ones that start a turn are dropped. */
	finish(userAbortGeneration: number): DeferredAgentSettledBatch {
		const batch =
			this.#generation === userAbortGeneration
				? { actions: this.#actions, turnClaims: this.#turnClaims }
				: { actions: this.#actions.filter((action) => !this.#turnActions.has(action)), turnClaims: [] };
		this.#reset();
		return batch;
	}

	cancel(): void {
		for (const claim of this.#turnClaims) claim.resolve("finished-without-start");
		this.#reset();
	}

	#reset(): void {
		this.#generation = undefined;
		this.#actions = [];
		this.#turnActions.clear();
		this.#turnClaims = [];
	}
}
