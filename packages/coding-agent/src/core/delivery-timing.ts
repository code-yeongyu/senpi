import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import type { RetryCallbacks } from "@earendil-works/pi-ai";
import { envValue } from "./brand.ts";

type Gate = "pre_prompt" | "before_agent_start" | "final";
type Operation =
	| "compact"
	| "summary_history"
	| "summary_prefix"
	| "summary_extension"
	| "summary_remote"
	| "warm_wait"
	| "retry_wait";
type Phase = Gate | `${Gate}.${Operation}` | "existing_work" | "persist" | "reconcile_wait" | "reconcile_pass";

// The two compactions have the same public reason. Carry only the gate, never a
// session, delivery, request or provider object. Detached work can outlive a gate.
const currentGate = new AsyncLocalStorage<{ name: Gate; active: boolean }>();

function start(phase: Phase): () => void {
	const begin = performance.now();
	write(`${phase} start`);
	return () => write(`${phase} finish ${(performance.now() - begin).toFixed(3)}ms`);
}

function write(line: string): void {
	// The supervised stream decorates writes with time and process identity.
	// Write only our short record to fd 2; a broken pipe then fails here,
	// not in a later stream error shared with ordinary stderr users.
	try {
		fs.writeSync(2, `senpi delivery-timing ${line}\n`);
	} catch {
		// A closed diagnostic stream must not change delivery custody or mask an abort.
	}
}

export function beginDeliveryPhase(phase: "existing_work" | "persist" | "reconcile_wait" | "reconcile_pass") {
	return envValue("DELIVERY_TIMING") === "1" ? start(phase) : undefined;
}

export function deliveryGate<T>(delivery: boolean, name: Gate, run: () => Promise<T>): Promise<T> {
	if (!delivery || envValue("DELIVERY_TIMING") !== "1") return run();
	const gate = { name, active: true };
	const finish = start(name);
	return currentGate.run(gate, run).finally(() => {
		gate.active = false;
		finish();
	});
}

export function beginDeliveryOperation(operation: Operation) {
	const gate = currentGate.getStore();
	return gate?.active ? start(`${gate.name}.${operation}`) : undefined;
}

/** Preserve all three retry hooks, including cancellation during backoff. */
export function observeSummaryRetries(callbacks?: RetryCallbacks): RetryCallbacks | undefined {
	if (!currentGate.getStore()?.active) return callbacks;
	let finish: (() => void) | undefined;
	const settled = () => {
		finish?.();
		finish = undefined;
	};
	return {
		onRetryScheduled(...args) {
			finish = beginDeliveryOperation("retry_wait");
			return callbacks?.onRetryScheduled?.(...args);
		},
		onRetryAttemptStart() {
			settled();
			return callbacks?.onRetryAttemptStart?.();
		},
		onRetryFinished(...args) {
			settled();
			return callbacks?.onRetryFinished?.(...args);
		},
	};
}
