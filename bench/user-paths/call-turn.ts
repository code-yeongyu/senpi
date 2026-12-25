import { BenchError } from "./errors.ts";
import type { ModelTurn, ToolCall } from "./path.ts";
import { compose, shows } from "./steps.ts";
import type { Mark, OmoTerminal } from "./terminal.ts";

const ANSWER = "All calls are done.";

export interface ScriptedCall {
	readonly call: ToolCall;
	/** What the tool returns. No request holds it before the call ran, so it proves that the call did. */
	readonly result: string;
}

export interface TimedCalls {
	readonly from: Mark;
	/** Per call: last byte of the answer with the call sent until the next request, with its result, was received. */
	readonly roundTripMs: readonly number[];
}

/** The model's side of a turn that makes these calls one after another and then answers. */
export function callTurns(calls: readonly ScriptedCall[]): readonly ModelTurn[] {
	return [
		...calls.map(({ call }, index) =>
			// The pause inside the first answer is where the measurement starts, so the cost of Enter stays out of it.
			index === 0
				? { text: "Making the calls.", chunks: 2, chunkDelayMs: 300, toolCalls: [call] }
				: { toolCalls: [call] },
		),
		{ text: ANSWER },
	];
}

/** Sends a prompt that starts the turn scripted by `callTurns` and times every call in it. */
export async function timeCalls(omo: OmoTerminal, calls: readonly ScriptedCall[]): Promise<TimedCalls> {
	await compose(omo, "make the calls");
	omo.type("\r");
	await omo.request(1);
	const from = omo.mark();
	const roundTripMs: number[] = [];
	for (const [index, { call, result }] of calls.entries()) {
		const answeredAt = await omo.answered(index + 1);
		const next = await omo.request(index + 2);
		roundTripMs.push(next.receivedAt - answeredAt);
		const last = next.messages.at(-1);
		if (last?.role !== "tool" || last.text.trim() !== result) {
			throw new BenchError(`${call.name} call ${index + 1} returned ${JSON.stringify(last)}, not "${result}"`);
		}
	}
	return { from, roundTripMs };
}

/** Resolves once the answer that ends the turn is on screen. */
export const turnEnds = (omo: OmoTerminal): Promise<number> => omo.waitFor("the final answer", shows(ANSWER));
