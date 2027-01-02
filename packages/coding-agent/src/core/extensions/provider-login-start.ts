import { activeProviderScope, type ProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import type { ProviderConfig, ProviderLoginStartEvent } from "./types.ts";

type EmitLoginStart = (event: ProviderLoginStartEvent) => Promise<void>;

interface LoginStartRunner {
	readonly emitProviderLoginStart: EmitLoginStart;
	/** False from the runner's `session_shutdown` on. */
	readonly isRunning: () => boolean;
}

/** The runners built inside each session's scope: the session's own first, then those of its subagents. */
const runnersByScope = new WeakMap<ProviderScope, LoginStartRunner[]>();

/** Makes `runner` answer for the logins of the session whose scope it is built in. Returns how it leaves again. */
export function joinSessionLogins(runner: LoginStartRunner): () => void {
	const scope = activeProviderScope();
	if (scope === undefined) return () => {};
	const runners = runnersByScope.get(scope) ?? [];
	runnersByScope.set(scope, runners);
	// A reload builds the new runner once the old one has shut down. It goes before the old one, which starts again if
	// the reload fails, and so before the subagents.
	const stopped = runners.findIndex((other) => !other.isRunning());
	runners.splice(stopped < 0 ? runners.length : stopped, 0, runner);
	return () => {
		const at = runners.indexOf(runner);
		if (at >= 0) runners.splice(at, 1);
	};
}

/**
 * The sessions of a host share one ModelRuntime, where the last registration of a provider replaces the others: a
 * warm's, another session's, a finished subagent's (senpi#10204). So the session that runs the login answers, and
 * the runtime that registered the provider only where a login runs outside any session's scope.
 */
function emitInSession(event: ProviderLoginStartEvent, registered: EmitLoginStart): Promise<void> {
	const scope = activeProviderScope();
	const session = scope && runnersByScope.get(scope)?.find((runner) => runner.isRunning());
	return session ? session.emitProviderLoginStart(event) : registered(event);
}

/**
 * Wraps a registered provider's OAuth login so `provider_login_start` is awaited before the provider's own login
 * code runs. Every login entry point (TUI, RPC, account commands) reaches the registered config, so one wrap at
 * registration covers them all.
 */
export function withProviderLoginStart(
	provider: string,
	config: ProviderConfig,
	registered: EmitLoginStart,
): ProviderConfig {
	const oauth = config.oauth;
	if (!oauth) return config;
	return {
		...config,
		oauth: {
			...oauth,
			login: async (callbacks) => {
				const event: ProviderLoginStartEvent = {
					type: "provider_login_start",
					provider,
					signal: callbacks.signal ?? new AbortController().signal,
					progress: (message) => callbacks.onProgress?.(message),
				};
				await emitInSession(event, registered);
				return oauth.login(callbacks);
			},
		},
	};
}
