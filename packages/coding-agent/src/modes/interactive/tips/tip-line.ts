import { type Component, Container, Spacer, Text, type TUI } from "@earendil-works/pi-tui";

/**
 * A tip is an aside, never a continuation of the block above it: every surface that shows one keeps
 * a blank line between the preceding content and the tip. The spacer is a sibling rather than the
 * `Text` component's own vertical padding, which would also pad the bottom and double up with the
 * trailing spacers these surfaces already own.
 */
export function appendTipLine(container: Container, tipLine: string): (visible: boolean) => void {
	const spacer = new Spacer(1);
	container.addChild(spacer);
	const tip = new Text(tipLine, 1, 0);
	container.addChild(tip);
	return (visible) => {
		spacer.setLines(visible ? 1 : 0);
		tip.setText(visible ? tipLine : "");
	};
}

// The default dock needs a gap, three editor rows and up to two footer rows. Keep the last
// two reply lines editable: a Markdown header needs its next line to become a table (#10036).
const DOCK_ROWS = 1 + 3 + 2;
const REPLY_ROWS = 2;

/** Only the optional tip yields space. The spinner may instead be embedded in the editor. */
export class WorkingTipRow extends Container {
	readonly #ui: TUI;
	readonly #spinner: Component | undefined;

	constructor(ui: TUI, line: string, spinner?: Component) {
		super();
		this.#ui = ui;
		this.#spinner = spinner;
		if (spinner) this.addChild(spinner);
		appendTipLine(this, line);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		if (this.#ui.mode !== "regular" || lines.length + DOCK_ROWS + REPLY_ROWS <= this.#ui.terminal.rows) return lines;
		if (!this.#spinner) return [];
		const [first] = this.renderedChildren(width) ?? [];
		return lines.slice(0, first?.height);
	}
}
