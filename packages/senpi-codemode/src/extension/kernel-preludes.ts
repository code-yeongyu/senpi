import type { KernelPreludeContribution } from "@code-yeongyu/senpi";
import type { CodemodeExtensionAPI } from "../index.ts";
import { reachableToolNames } from "./reachable-tools.ts";

type ToolRegistry = Pick<
	CodemodeExtensionAPI,
	"getActiveTools" | "getAllTools" | "getEvalBindings" | "dispatchEvalBinding"
>;

/** Older hosts may expose only metadata. Never install a global without its transport. */
export function supportsEvalBindings(pi: ToolRegistry): pi is Required<ToolRegistry> {
	return typeof pi.getEvalBindings === "function" && typeof pi.dispatchEvalBinding === "function";
}

/**
 * Standalone bindings plus globals from reachable tools (active or eval-exposed).
 * Read per cell, so a tool activated by `tool_search`, a by-name call, or a command shows up in the next cell
 * and a deactivated one disappears, whatever the registration order.
 */
export function activeKernelPreludes(pi: ToolRegistry): readonly KernelPreludeContribution[] {
	const active = reachableToolNames(pi);
	const preludes = pi
		.getAllTools()
		.flatMap((tool) => (tool.kernelPrelude && active.has(tool.name) ? [tool.kernelPrelude] : []));
	for (const { name, javascript, python, documentation } of supportsEvalBindings(pi) ? pi.getEvalBindings() : []) {
		preludes.push({ exports: [name], javascript, python, documentation });
	}
	return preludes;
}

/**
 * Identity of the registry-derived parts of the eval description (contribution doc lines and the eval-only tool
 * names); the eval tool re-registers only when it changes.
 */
export function evalDescriptionKey(
	preludes: readonly KernelPreludeContribution[],
	evalOnlyTools: readonly string[],
): string {
	return JSON.stringify([preludes.map((prelude) => prelude.documentation), evalOnlyTools]);
}

/**
 * The contributions the eval description documents. Like the monitor probe, an unreadable registry (the loader's
 * action methods throw until the runtime binds) teaches nothing; the per-cell read still surfaces any error.
 */
export function promptKernelPreludes(pi: ToolRegistry): readonly KernelPreludeContribution[] {
	try {
		return activeKernelPreludes(pi);
	} catch {
		return [];
	}
}
