const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const LIMIT = 80;

/**
 * Text from a settings file, the command line or an extension, as a notice or an error may show it. A project ships some
 * of these files: control and format characters become visible, so none of them moves the cursor, starts a line of its own
 * or hides a word, and one entry can't fill the screen.
 */
export function noticeText(text: string): string {
	let shown = "";
	let length = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const hex = code.toString(16);
		const piece = !HIDDEN.test(char) ? char : code > 0xff ? `\\u{${hex}}` : `\\x${hex.padStart(2, "0")}`;
		length += piece === char ? 1 : piece.length;
		if (length > LIMIT) return `${shown}…`;
		shown += piece;
	}
	return shown;
}
