/**
 * Lazy boundary for `undici`.
 *
 * Under Bun the CLI keeps Bun's native fetch (#1890), so undici serves only the webfetch tool's requests and the
 * experimental Radius relay's WebSocket. It still loaded on every start, because the entry points reached it through
 * a static import in `http-dispatcher.ts`; under Bun it now loads on first use unless the environment names a proxy.
 * Node still loads it at startup through {@link prepareHttpDispatcher}, so the dispatcher and undici's fetch globals
 * are in place before any request.
 *
 * The loader hands the module to `http-dispatcher.ts`, which installs the configured dispatcher, before any caller
 * receives it, so no request runs on undici's default dispatcher.
 *
 * Follows the repository's documented lazy-boundary pattern (`packages/ai/src/api/*.lazy.ts`);
 * `test/startup-import-graph.test.ts` fails if a static edge to undici reappears.
 */
import { adoptUndici, configureHttpDispatcher, type UndiciModule } from "./http-dispatcher.ts";

/**
 * What `import("undici")` resolves to. A native loader gives undici's module namespace, with every export on it. The
 * release bundle splits undici, a CommonJS package, into a chunk whose only export is `default` (undici's
 * `module.exports`), so there the exports sit under `default`.
 */
export type LoadedUndici = UndiciModule | { readonly default: UndiciModule };

let loading: Promise<UndiciModule> | undefined;

/** Loads undici once and installs the configured dispatcher before resolving; a failed load is not cached. */
export function loadUndici(): Promise<UndiciModule> {
	loading ??= import("undici")
		.then((loaded) => {
			const undici = undiciExports(loaded);
			adoptUndici(undici);
			return undici;
		})
		.catch((error: unknown) => {
			loading = undefined;
			throw error;
		});
	return loading;
}

/**
 * The dispatcher step of the entry points and `main()`: records the configuration, then loads undici where it must be
 * in place before this resolves. Node needs undici's fetch globals before any request. Bun's native fetch never uses
 * the dispatcher, so under Bun undici loads here only when the environment names a proxy: building the proxy agent is
 * what rejects an invalid proxy URL, with undici's own error, and that must still fail at this step.
 */
export async function prepareHttpDispatcher(timeoutMs?: number): Promise<void> {
	configureHttpDispatcher(timeoutMs);
	if (process.versions.bun === undefined || namesEnvironmentProxy()) await loadUndici();
}

/** undici's exports, from the namespace or, in the release bundle, from its `default`. */
export function undiciExports(loaded: LoadedUndici): UndiciModule {
	return holdsUndiciExports(loaded) ? loaded : loaded.default;
}

/**
 * Whether the loaded module holds undici's exports itself. Only `in` tests: reading a missing `default` throws on a
 * partial test mock of undici, which holds neither `EnvHttpProxyAgent` nor `default`.
 */
function holdsUndiciExports(loaded: LoadedUndici): loaded is UndiciModule {
	return "EnvHttpProxyAgent" in loaded || !("default" in loaded);
}

/**
 * The variables, in undici's precedence, from which `EnvHttpProxyAgent` builds a proxy agent. NO_PROXY only filters
 * hosts and cannot fail, so it does not force the load.
 */
function namesEnvironmentProxy(): boolean {
	const { env } = process;
	return Boolean(env.http_proxy ?? env.HTTP_PROXY) || Boolean(env.https_proxy ?? env.HTTPS_PROXY);
}
