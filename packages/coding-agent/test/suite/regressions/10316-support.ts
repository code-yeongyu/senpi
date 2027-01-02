import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import type { TerminalToolContext } from "../../../src/core/extensions/builtin/terminal/tools/context.ts";

export function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find((block) => block.type === "text")?.text ?? "";
}

export function contextFor(
	manager: TerminalManager,
	cols = 80,
	rows = 24,
	extra: Partial<TerminalToolContext> = {},
): TerminalToolContext {
	return {
		manager,
		cwd: process.cwd(),
		defaultCols: cols,
		defaultRows: rows,
		getEnv: () => ({ ...process.env }),
		...extra,
	};
}
