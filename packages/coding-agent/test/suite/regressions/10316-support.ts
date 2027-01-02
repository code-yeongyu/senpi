import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import type { MonitorEvent } from "../../../src/core/extensions/builtin/terminal/monitor-registry.ts";
import type {
	TerminalToolContext,
	TerminalToolResult,
} from "../../../src/core/extensions/builtin/terminal/tools/context.ts";

export function firstText(result: Pick<TerminalToolResult, "content">): string {
	return result.content.find((block) => block.type === "text")?.text ?? "";
}

export function resultText(result: TerminalToolResult): string {
	return result.content.map((block) => block.text ?? "").join("\n");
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

export function nodeEval(script: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

export class MonitorEventSink {
	readonly events: MonitorEvent[] = [];
	readonly #listeners = new Set<(event: MonitorEvent) => void>();

	push(event: MonitorEvent): void {
		this.events.push(event);
		for (const listener of this.#listeners) listener(event);
	}

	waitFor(predicate: (event: MonitorEvent) => boolean): Promise<MonitorEvent> {
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.#listeners.delete(listener);
				reject(new Error("timed out waiting for monitor event"));
			}, 10_000);
			const listener = (event: MonitorEvent) => {
				if (!predicate(event)) return;
				clearTimeout(timeout);
				this.#listeners.delete(listener);
				resolve(event);
			};
			this.#listeners.add(listener);
		});
	}
}
