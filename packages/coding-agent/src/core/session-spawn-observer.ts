import { activeProviderScope, type ProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import type { SessionSpawnRecord } from "./session-spawn-attestation.ts";

/** A receipt for this launch, not for the next process to have its pid or session id. */
interface LaunchReceipt {
	identified(record: SessionSpawnRecord | undefined): void;
	exited(): void;
}

interface SpawnObserver {
	readonly durableSessionId: string;
	launched(pid: number): LaunchReceipt | undefined;
}

// A bundled extension and the host may load different engine copies. Key by the actual opening's
// scope, not by a string a caller can reuse on another host, following a close, or after a swap.
interface SpawnObservers {
	bind(scope: ProviderScope, observer: SpawnObserver): void;
	get(scope: ProviderScope): SpawnObserver | undefined;
}
const observers = realmRegistry(
	"@code-yeongyu/senpi/session-spawn-observers/v1",
	(): SpawnObservers => {
		const byScope = new WeakMap<ProviderScope, SpawnObserver>();
		return {
			bind: (scope, observer) => byScope.set(scope, observer),
			get: (scope) => byScope.get(scope),
		};
	},
	(value): value is SpawnObservers => hasFunctions(value, ["bind", "get"]),
);

export function bindSpawnObserver(scope: ProviderScope, observer: SpawnObserver): void {
	observers.bind(scope, observer);
}

export function observeSessionSpawn(sessionId: string, pid: number): LaunchReceipt | undefined {
	const scope = activeProviderScope();
	if (scope?.state !== "active") return undefined;
	const observer = observers.get(scope);
	return observer?.durableSessionId === sessionId ? observer.launched(pid) : undefined;
}
