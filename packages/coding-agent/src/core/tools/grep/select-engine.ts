import { type GrepEngine, GrepEngineError } from "./engine.ts";
import { identityFilesForNativeSearch, identityWalk } from "@code-yeongyu/senpi-machine-ops";
import type { NativeGrepLoaderOptions } from "./native-loader.ts";

export type GrepEngineSelectorOptions = NativeGrepLoaderOptions;

let singleton: Promise<GrepEngine> | undefined;

export function resolveGrepEngine(options: GrepEngineSelectorOptions = {}): Promise<GrepEngine> {
	const useSingleton = Object.keys(options).length === 0;
	if (useSingleton && singleton) return singleton;
	const promise = selectEngine(options);
	if (useSingleton) singleton = promise;
	return promise;
}

async function selectEngine(options: GrepEngineSelectorOptions): Promise<GrepEngine> {
	const env = options.env ?? process.env;
	const requested = env.SENPI_GREP_ENGINE ?? "auto";
	if (requested !== "auto" && requested !== "rg" && requested !== "native") {
		throw new GrepEngineError("ENGINE_UNAVAILABLE", `Unknown SENPI_GREP_ENGINE value: ${requested}`);
	}
	if (requested === "rg") return loadRgEngine();
	if (requested === "native") return loadNativeEngine(options, env);
	try {
		return await loadNativeEngine(options, env);
	} catch (error) {
		// A stale or corrupt addon must not take grep down in auto mode; SENPI_GREP_ENGINE=native keeps it fatal.
		const { NativeGrepSentinelMismatchError } = await import("./native-loader.ts");
		if (error instanceof NativeGrepSentinelMismatchError) {
			console.warn(
				`[grep] ${error.message}; falling back to rg. Reinstall senpi to restore a matching native prebuild, or set SENPI_GREP_ENGINE=native to make this an error.`,
			);
			return loadRgEngine();
		}
		if (!(error instanceof GrepEngineError) || error.code !== "ENGINE_UNAVAILABLE") throw error;
		console.warn(`[grep] native engine unavailable; falling back to rg: ${error.message}`);
		return loadRgEngine();
	}
}

async function loadRgEngine(): Promise<GrepEngine> {
	const module = await import("./rg-engine.ts");
	return module.createRgEngine();
}

async function loadNativeEngine(options: GrepEngineSelectorOptions, env: NodeJS.ProcessEnv): Promise<GrepEngine> {
	const { loadNativeGrep } = await import("./native-loader.ts");
	const loaded = loadNativeGrep({ ...options, env });
	if (!loaded.native) {
		throw new GrepEngineError("ENGINE_UNAVAILABLE", `${loaded.diagnostic.message} ${loaded.diagnostic.cause}`);
	}
	const { createNativeEngine } = await import("./native-engine.ts");
	const guarded = loaded.native.grepGuarded;
	if (!guarded)
		throw new GrepEngineError(
			"ENGINE_UNAVAILABLE",
			"The installed native grep does not enforce protected file access",
		);
	return createNativeEngine({
		...loaded.native,
		grep: async (options, signal) => {
			const policies = await Promise.all(options.paths.map(identityWalk));
			return guarded(
				options,
				await identityFilesForNativeSearch(),
				// Identity files under a walkable parent are pruned like dedicated roots; the walker prunes by path prefix.
				[...new Set(policies.flatMap((p) => [...p.dirs, ...p.files]))],
				signal,
			);
		},
	});
}

export function resetGrepEngineForTests(): void {
	singleton = undefined;
}
