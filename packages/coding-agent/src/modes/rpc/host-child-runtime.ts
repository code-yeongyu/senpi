import { existsSync, realpathSync } from "node:fs";
import { type BunReexecInput, processBunRuntimeOptions, resolveBunReexec } from "../../bun-runtime.ts";
import { isBundledNode } from "../../config.ts";
import { hasInheritedInspectorOption } from "../../inspector-policy.ts";
import { runtimeExecArgv } from "../../utils/runtime-exec-argv.ts";
import { resolveCliMainPath } from "./host-cli-entry.ts";

/** How the supervisor starts its host child so that the spawned process IS the host (senpi#9422). */
export interface HostChildRuntime {
	/** The Bun the CLI entry would have handed itself to; absent when the child stays on this runtime. */
	readonly bunPath?: string;
	/**
	 * Whether the child must be told not to relaunch itself for its runtime flags. Only then: the marker reaches
	 * everything the host starts later. Never for an inherited Inspector option, which needs the entry's own relaunch
	 * to move the debugger.
	 */
	readonly marked: boolean;
}

/**
 * Take the two decisions `cli.ts` would take in the child. Left to the child, each makes it start a second copy of
 * itself and wait: `host-child.pid` then names the waiting process, the real host is in no pid file, and the
 * supervisor cannot end it once the waiting one is gone. Loaded lazily: it is outside the supervisor's startup graph.
 */
export function resolveHostChildRuntime(
	entry: string = resolveCliMainPath(),
	bundled: boolean = isBundledNode,
	input: Omit<BunReexecInput, "scriptRealPath"> = {
		versions: process.versions,
		hasInheritedInspectorOption: hasInheritedInspectorOption(),
		options: processBunRuntimeOptions(existsSync, realpathSync),
	},
	flags: readonly string[] = runtimeExecArgv(),
): HostChildRuntime {
	const marked = flags.length > 0 && !input.hasInheritedInspectorOption;
	// Unbundled, the child's entry is `cli-main`, which never changes its runtime.
	if (!bundled) return { marked };
	let scriptRealPath = entry;
	try {
		scriptRealPath = input.options.realpath(entry);
	} catch {
		// An entry that cannot be resolved is classified as named, as `cli.ts` does.
	}
	const decision = resolveBunReexec({ ...input, scriptRealPath });
	if (decision.action === "stay") return { marked };
	// This runtime's flags stay behind; Bun takes its own from BUN_OPTIONS.
	return { bunPath: decision.bunPath, marked: Boolean(input.options.env.BUN_OPTIONS) };
}
