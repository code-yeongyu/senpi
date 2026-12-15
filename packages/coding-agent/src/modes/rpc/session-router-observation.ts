import type { RouterContext } from "./session-router-context.ts";

/** One host snapshot per listing. A heap walk for each row blocks every session on the host loop. */
export function listingMemory(view: RouterContext["hostMemoryView"]) {
	const mainHeap = view?.mainHeapBytes() ?? 0;
	const bySession = new Map<string, { bytes: number; count: number }>();
	for (const kernel of view?.kernels() ?? []) {
		const total = bySession.get(kernel.sessionId) ?? { bytes: 0, count: 0 };
		total.bytes += kernel.liveBytes;
		total.count++;
		bySession.set(kernel.sessionId, total);
	}
	return (sessionId: string) => {
		const kernels = bySession.get(sessionId);
		return {
			main_heap_bytes: mainHeap,
			kernel_heap_bytes: kernels?.bytes ?? 0,
			kernel_count: kernels?.count ?? 0,
		};
	};
}

export function acknowledgePrompt(host: RouterContext, id: string | undefined, sessionId: string): void {
	const connection = host.writer.currentConnection();
	if (id === undefined || connection === undefined) return;
	const inFlight = Math.max(0, (host.activeRequests.get(sessionId) ?? 1) - 1);
	host.writer.sendOpenQueued(connection, {
		type: "queued",
		for_request: id,
		position: inFlight + 1,
		in_flight: inFlight,
	});
}

/** Resolves once the only request in flight for `sessionId` is the caller's own. */
export function otherRequestsSettled(host: RouterContext, sessionId: string): Promise<void> {
	return new Promise((resolve) => {
		const listeners = host.requestSettledListeners.get(sessionId) ?? new Set<() => void>();
		const check = (): void => {
			if ((host.activeRequests.get(sessionId) ?? 0) > 1) return;
			listeners.delete(check);
			if (listeners.size === 0) host.requestSettledListeners.delete(sessionId);
			resolve();
		};
		listeners.add(check);
		host.requestSettledListeners.set(sessionId, listeners);
		check();
	});
}
