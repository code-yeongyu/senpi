/** What may stand before a fence on its line: blockquote and list markers. */
const CONTAINER = /^(?:\s*(?:>|[-*+]\s|\d{1,9}[.)]\s))*\s*/;
/** The text after a backtick fence holds no backtick; otherwise the line is inline code. */
const FENCE = /^(`{3,})[^`]*$|^(~{3,})/;

/** Follows Markdown code fences through a text given line by line. */
export class CodeFence {
	#open = "";

	/** Whether the line is a fence or stands inside one. */
	covers(line: string): boolean {
		const text = line.replace(CONTAINER, "").trimEnd();
		const match = FENCE.exec(text);
		const fence = match?.[1] ?? match?.[2];
		if (this.#open === "") {
			if (fence === undefined) return false;
			this.#open = fence;
			return true;
		}
		if (fence === text && fence.startsWith(this.#open)) this.#open = "";
		return true;
	}
}
