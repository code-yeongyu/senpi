import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import type { RetryCallbacks } from "@earendil-works/pi-ai";
import { envValue } from "./brand.ts";
import { RATE_LIMITED } from "./retry-wait.ts";

type Gate = "pre_prompt" | "before_agent_start" | "final";
type Operation =
	| "compact"
	| "summary_history"
	| "summary_prefix"
	| "summary_extension"
	| "summary_remote"
	| "warm_wait"
	| "retry_wait"
	| "rate_limit_wait";
type Phase =
	| Gate
	| `${Gate}.${Operation}`
	| "provider.retry_wait"
	| "provider.rate_limit_wait"
	| "existing_work"
	| "persist"
	| "reconcile_wait"
	| "reconcile_pass";

// The two compactions have the same public reason. Carry only the gate, never a
// session, delivery, request or provider object. Detached work can outlive a gate.
const currentGate = new AsyncLocalStorage<{ name: Gate; active: boolean }>();

function start(phase: Phase): () => void {
	const begin = performance.now();
	write(`${phase} start`);
	return () => write(`${phase} finish ${(performance.now() - begin).toFixed(3)}ms`);
}

// Serialize the short records without blocking session work or accumulating
// unbounded output if the reader stalls. Only fixed diagnostic strings queue.
const pending: string[] = [];

function write(line: string): void {
	if (pending.length >= 64) return;
	pending.push(`senpi delivery-timing ${line}\n`);
	if (pending.length === 1) flush();
}

function flush(): void {
	const record = pending[0];
	if (!record) return;
	// The supervised stream decorates writes with process identity. Use fd 2
	// directly so a broken pipe also stays out of ordinary stderr's error path.
	try {
		fs.write(2, record, (error, written) => {
			if (error || written === 0) {
				pending.length = 0;
				return;
			}
			if (written === record.length) pending.shift();
			else pending[0] = record.slice(written);
			flush();
		});
	} catch {
		pending.length = 0;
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
			finish = beginDeliveryOperation(RATE_LIMITED.test(String(args[3] ?? "")) ? "rate_limit_wait" : "retry_wait");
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

/**
 * A session's auto-retry backoff between a failed provider request and its retry (senpi#8704): a rate-limit wait is
 * named apart from any other retry. Fed every session event; only the wait's kind and duration are written.
 */
export function providerWait(): (event: { readonly type: string; readonly errorMessage?: string }) => void {
	let finish: (() => void) | undefined;
	return (event) => {
		if (event.type === "auto_retry_start") {
			finish?.();
			finish =
				envValue("DELIVERY_TIMING") === "1"
					? start(RATE_LIMITED.test(event.errorMessage ?? "") ? "provider.rate_limit_wait" : "provider.retry_wait")
					: undefined;
		} else if (event.type === "agent_start" || event.type === "auto_retry_end") {
			finish?.();
			finish = undefined;
		}
	};
}
