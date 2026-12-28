import { type Component, nextRenderRevision } from "../tui.ts";
import { setLineSource } from "../selection-source.ts";

/**
 * Spacer component that renders empty lines
 */
export class Spacer implements Component {
	private lines: number;
	private revision = nextRenderRevision();

	constructor(lines: number = 1) {
		this.lines = lines;
	}

	setLines(lines: number): void {
		this.lines = lines;
		this.markRevision();
	}

	invalidate(): void {
		this.markRevision();
	}

	/** Instances that expose a revision advance the shared clock; others (e.g. an animated subclass) stay local. */
	private markRevision(): void {
		this.revision = this.getRenderRevision() === undefined ? this.revision + 1 : nextRenderRevision();
	}

	getRenderRevision(): number | undefined {
		return Object.getPrototypeOf(this) === Spacer.prototype ? this.revision : undefined;
	}

	render(_width: number): string[] {
		return spacerLines(this.lines);
	}
}

/** Blank layout rows are excluded from selections, unlike hard blank lines in text. */
export function spacerLines(count: number): string[] {
	const result: string[] = [];
	for (let i = 0; i < count; i++) {
		result.push("");
		setLineSource(result, i, null);
	}
	return result;
}
