export type Side = "A" | "B";

/** One counted run of a compare: its pair number and the order its two sides run in. */
export interface PairStep {
	readonly pair: number;
	readonly order: readonly [Side, Side];
}

/** Pair 1 runs A then B, pair 2 runs B then A, and so on, so the order never favours one build. */
export function pairOrder(pair: number): readonly [Side, Side] {
	return pair % 2 === 1 ? ["A", "B"] : ["B", "A"];
}

/** The counted pairs 1..pairs with their alternating side order. */
export function pairSteps(pairs: number): readonly PairStep[] {
	const steps: PairStep[] = [];
	for (let pair = 1; pair <= pairs; pair++) steps.push({ pair, order: pairOrder(pair) });
	return steps;
}
