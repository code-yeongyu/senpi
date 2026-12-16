import type { TSchema } from "typebox";
import type { ExtensionAPI, ToolDefinition } from "../../types.ts";

export function registerToolsPreservingActiveSet<TParams extends TSchema, TDetails, TState>(
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool" | "registerTools">,
	tools: readonly ToolDefinition<TParams, TDetails, TState>[],
	intendedActiveTools: readonly string[] = pi.getActiveTools(),
): void {
	const intendedSet = [...intendedActiveTools];
	const sorted = [...tools].sort((left, right) => left.name.localeCompare(right.name));
	if (sorted.length > 1 && pi.registerTools) {
		pi.registerTools(sorted);
	} else {
		for (const tool of sorted) pi.registerTool(tool);
	}
	pi.setActiveTools(intendedSet);
}
