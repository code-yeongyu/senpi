import { layoutFrameLines } from "../layout.ts";
import { copyLineSources } from "../selection-source.ts";
import { joinLineArrays } from "../tui.ts";
import { spacerLines } from "./spacer.ts";
import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class VStack extends Stack {
	protected readonly layoutType = "vstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	override render(width: number): string[] {
		const viewport = { width: Math.max(1, width), height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		const rendered = entries.map(
			(entry) => layoutFrameLines(entry.component, viewport.width) ?? entry.component.render(viewport.width),
		);
		const sizes = allocateStackSizes(
			entries,
			rendered.map((lines) => lines.length),
			undefined,
			this.gap,
		);
		const chunks: string[][] = [];
		const gap = entries.length > 1 && this.gap > 0 ? spacerLines(this.gap) : undefined;
		for (let index = 0; index < entries.length; index++) {
			if (index > 0 && gap) chunks.push(gap);
			const lines = rendered[index]!;
			const size = sizes[index]!;
			// Clip the sources along with the rows so they cannot spill into the next child.
			chunks.push(lines.length > size ? copyLineSources(lines, lines.slice(0, size)) : lines);
			if (lines.length < size) chunks.push(spacerLines(size - lines.length));
		}
		return joinLineArrays(chunks);
	}
}

export type { StackChild, StackEntry, StackEntryOptions, StackOptions } from "./stack.ts";
