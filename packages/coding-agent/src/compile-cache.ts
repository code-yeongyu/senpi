import * as nodeModule from "node:module";
import { dirname } from "node:path";
import {
	CONFIG_COMMAND_ARGV,
	HOST_COMMAND_ARGV,
	isPackageCommandArgv,
	SCHEDULE_COMMAND_ARGV,
} from "./cli/deferred-commands.ts";

// Enabling the on-disk V8 code cache trades a little startup IO for skipped compilation of the
// CLI's large module graph. The directory never goes into process.env (senpi#9540): every command, extension and
// eval kernel of the user would inherit it, and write the compiled code of the user's own projects there. An engine
// process that is started again (an isolated launch, a prepare child) calls enableStartupCompileCache() itself and
// gets the same directory, since runtimes derive the default from the temp directory. A NODE_COMPILE_CACHE the user
// set stays as it is, for the engine and for every child.
//
// The API is read off the namespace rather than imported by name on purpose: a named import of an
// export the runtime does not provide is a link-time SyntaxError, which no runtime guard can catch.
// The bun-compiled binary (dist/pi) runs this file, so the lookup has to stay late-bound.
//
/**
 * Whether this runtime warms its compile cache in a child before the session starts (runtime-snapshot/prepare-child.ts).
 * Node persists an entry while each module compiles, so its launch warms a child first and starts from compiled
 * entries. Bun writes entries only at exit or on an explicit flush, so a child would serialize its whole engine
 * initialization in front of the first prompt; a Bun launch loads once in-process and flushes before its mode starts.
 */
export type RuntimeVersions = Readonly<Record<string, string | undefined>>;

export function preparesCompileCacheInChild(versions: RuntimeVersions = process.versions): boolean {
	return typeof versions.bun !== "string";
}

/**
 * Persists the compile cache a Bun launch populated itself, before the first prompt, so the cache write never moves
 * into shutdown. Node entries persist while modules compile and its launches warm a child instead.
 */
const COLD_FLUSH_RECLAIM_THRESHOLD_BYTES = 4 * 1024 * 1024;

function reclaimColdFlushMemory(): void {
	const bunRuntime: unknown = Reflect.get(globalThis, "Bun");
	if (typeof bunRuntime !== "object" || bunRuntime === null) return;
	const gc: unknown = Reflect.get(bunRuntime, "gc");
	if (typeof gc === "function") Reflect.apply(gc, bunRuntime, [true]);
	const shrink: unknown = Reflect.get(bunRuntime, "shrink");
	if (typeof shrink === "function") Reflect.apply(shrink, bunRuntime, []);
}

export function flushStartupCompileCache(versions: RuntimeVersions = process.versions): void {
	if (preparesCompileCacheInChild(versions)) return;
	const flush = (nodeModule as Partial<typeof nodeModule>).flushCompileCache;
	if (typeof flush !== "function") return;
	const rssBefore = process.memoryUsage.rss();
	try {
		flush();
	} catch {
		// no-excuse-ok: catch - startup must never fail because the code cache cannot be flushed.
		return;
	}
	// Bun's compile-cache serialization spikes native RSS by ~80-100 MiB on a cold flush; reclaim
	// transient buffers immediately when the flush actually grew resident memory, without paying
	// a full GC on warm launches where flushCompileCache() is a no-op.
	if (process.memoryUsage.rss() - rssBefore > COLD_FLUSH_RECLAIM_THRESHOLD_BYTES) {
		reclaimColdFlushMemory();
	}
}

// Resolves true when this process caches compiled code from here on: only such a launch prepares its first run of a
// build in a child (runtime-snapshot/prepare-child.ts), so every exemption below never waits for one.
export async function enableStartupCompileCache(): Promise<boolean> {
	const enable = (nodeModule as Partial<typeof nodeModule>).enableCompileCache;
	if (typeof enable !== "function") {
		return false;
	}
	const args = process.argv.slice(2);
	// Match cli.ts's engine-free root version fast path, even for flag-like option values.
	if (
		!isPackageCommandArgv(args) &&
		args[0] !== CONFIG_COMMAND_ARGV &&
		(args.includes("--version") || args.includes("-v"))
	) {
		return false;
	}
	let scheduleWatch = false;
	if (args[0] === SCHEDULE_COMMAND_ARGV && args[1] === "run") {
		for (let index = 2; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--watch") scheduleWatch = true;
			else if (["--exec", "--poll-seconds", "--timeout-seconds", "--concurrency"].includes(arg ?? "")) index++;
		}
	}
	if (
		isPackageCommandArgv(args) ||
		args[0] === HOST_COMMAND_ARGV ||
		(args[0] === SCHEDULE_COMMAND_ARGV && !scheduleWatch)
	) {
		return false;
	}
	if (
		!scheduleWatch &&
		args.some((arg) => ["--help", "-h", "--export", "--list-models", "--list-tips"].includes(arg))
	) {
		// Bun writes the cold cache at exit, making metadata-only launches slower (#3166).
		// Parse only candidate invocations: ordinary sessions enable the cache before loading
		// even the argument parser, while flag-like prompt/option values still retain caching.
		try {
			const { parseArgs } = await import("./cli/args.ts");
			const parsed = parseArgs(args);
			if (
				parsed.version ||
				parsed.export ||
				parsed.listModels !== undefined ||
				parsed.listTips ||
				(parsed.help && !(parsed.mode === "rpc" && parsed.multiSession))
			) {
				return false;
			}
		} catch {
			// The decision is only an optimization. On parse/import failure enable as before;
			// the real CLI owns argument errors and must retain its existing output and exit code.
		}
	}
	// A cache directory that cannot be created (read-only or sandboxed HOME/TMPDIR) must not break
	// startup: the cache is an optimization, so every failure degrades to plain compilation.
	try {
		return enable().directory !== undefined;
	} catch {
		// Startup must never fail because the code cache is unavailable.
		return false;
	}
}

/** Set in the environment of a worker whose NODE_COMPILE_CACHE is the engine's and not the user's. */
const WORKER_COMPILE_CACHE_ENV = "SENPI_WORKER_COMPILE_CACHE";

/**
 * Worker options that keep a heavy engine worker on this process's compile cache. Node gives a worker the cache only
 * through NODE_COMPILE_CACHE, read before the worker compiles its static imports, so the worker's own copy of the
 * environment names it and the entry drops it first (worker-compile-cache.ts). Bun workers share the cache anyway.
 */
export function workerCompileCacheOptions(versions: RuntimeVersions = process.versions): { env?: NodeJS.ProcessEnv } {
	if (typeof versions.bun === "string" || process.env.NODE_COMPILE_CACHE !== undefined) return {};
	const directory = (nodeModule as Partial<typeof nodeModule>).getCompileCacheDir?.();
	if (directory === undefined) return {};
	// Without its last segment, <version>-<arch>-<hash>-<uid>: a worker given the full path nests a second one in it.
	return { env: { ...process.env, NODE_COMPILE_CACHE: dirname(directory), [WORKER_COMPILE_CACHE_ENV]: "1" } };
}

/** In a worker: the cache is on by now, so what the worker starts must not inherit the engine's directory. */
export function dropWorkerCompileCacheEnv(env: NodeJS.ProcessEnv = process.env): void {
	if (env[WORKER_COMPILE_CACHE_ENV] === undefined) return;
	delete env[WORKER_COMPILE_CACHE_ENV];
	delete env.NODE_COMPILE_CACHE;
}
