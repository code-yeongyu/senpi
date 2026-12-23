import { type Component, Container } from "../tui.ts";
import { stripTerminalSequences } from "../utils.ts";

/** A component can occur more than once, e.g. a spacer shared by all turns. */
export type ChildAddress = { readonly component: Component; readonly occurrence: number };

type Span = { component: Component; top: number; height: number };
type Anchor = {
	path: (ChildAddress & { parent: Container })[];
	textBefore: number;
	blankIndex: number | undefined;
};

/** Reject wrappers that insert or omit rows: their measured child spans no longer describe the output. */
function childSpan(parent: Span, width: number, target: number | ChildAddress): Span | undefined {
	if (!(parent.component instanceof Container)) return undefined;
	const children = parent.component.renderedChildren(width);
	if (!children) return undefined;
	let top = parent.top;
	let occurrence = 0;
	let found: Span | undefined;
	for (const { component, height } of children) {
		const matches =
			typeof target === "number"
				? top <= target && target < top + height
				: target.component === component && occurrence++ === target.occurrence;
		if (matches && height > 0) found = { component, height, top };
		top += height;
	}
	return top === parent.top + parent.height ? found : undefined;
}

// Logical text offset, not a terminal column. Wrapping can change padding, borders and style sequences.
function textLength(line: string): number {
	return stripTerminalSequences(line).replace(/[\s\u2500-\u259f]/gu, "").length;
}

function capture(root: Component, lines: readonly string[], width: number, row: number): Anchor | undefined {
	const current = lines[row];
	if (current === undefined) return undefined;
	const path: Anchor["path"] = [];
	let span: Span = { component: root, top: 0, height: lines.length };
	while (span.component instanceof Container) {
		const child = childSpan(span, width, row);
		if (!child) break;
		let occurrence = 0;
		let top = span.top;
		for (const entry of span.component.renderedChildren(width) ?? []) {
			if (top === child.top && entry.height > 0) break;
			if (entry.component === child.component) occurrence++;
			top += entry.height;
		}
		path.push({ parent: span.component, component: child.component, occurrence });
		span = child;
	}
	let textBefore = 0;
	let blanks = 0;
	for (let index = span.top; index < row; index++) {
		const line = lines[index];
		if (line === undefined) return undefined;
		const length = textLength(line);
		textBefore += length;
		blanks = length === 0 ? blanks + 1 : 0;
	}
	return { path, textBefore, blankIndex: textLength(current) === 0 ? blanks : undefined };
}

function locate(anchor: Anchor, root: Component, lines: readonly string[], width: number): number | undefined {
	let span: Span = { component: root, top: 0, height: lines.length };
	for (const step of anchor.path) {
		const child = childSpan(span, width, step);
		if (!child) return undefined;
		span = child;
	}
	let offset = anchor.textBefore;
	let blanks = anchor.blankIndex;
	const end = span.top + span.height;
	for (let row = span.top; row < end; row++) {
		const line = lines[row];
		if (line === undefined) return undefined;
		const length = textLength(line);
		if (offset <= 0 && blanks !== undefined) {
			if (length > 0 || blanks === 0) return row;
			blanks--;
		} else if (length > offset) return row;
		offset -= length;
	}
	return end - 1;
}

/** Only a width change needs the old layout. Capture before rendering replaces its child spans. */
export class ReadingPosition {
	private width: number | undefined;
	private lines: readonly string[] | undefined;
	private anchor: Anchor | undefined;
	private reflowing = false;

	reset(): void {
		this.anchor = undefined;
	}

	prepare(root: Component, width: number, row: number): boolean {
		this.reflowing = this.width !== undefined && width !== this.width;
		if (this.reflowing && this.width !== undefined && this.lines) {
			this.anchor ??= capture(root, this.lines, this.width, row);
		}
		return this.reflowing;
	}

	child(parent: Container): ChildAddress | undefined {
		return this.reflowing ? this.anchor?.path.find((step) => step.parent === parent) : undefined;
	}

	update(root: Component, width: number, lines: readonly string[] | undefined): number | undefined {
		this.width = width;
		this.lines = lines?.length ? lines : undefined;
		if (!this.reflowing) return undefined;
		this.reflowing = false;
		const row = this.anchor && this.lines && locate(this.anchor, root, this.lines, width);
		if (row === undefined) this.reset();
		return row;
	}
}
