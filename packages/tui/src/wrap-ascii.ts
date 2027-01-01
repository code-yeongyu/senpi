export function isPrintableAsciiRange(text: string, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

// Exact ECMAScript WhiteSpace + LineTerminator set stripped by String.prototype.trim.
function isTrimWhitespaceCodeUnit(code: number): boolean {
	if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
	if (code < 0x80) return false;
	return (
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

export function isTrimWhitespaceRange(text: string, start: number, end: number): boolean {
	for (let index = start; index < end; index++) {
		if (!isTrimWhitespaceCodeUnit(text.charCodeAt(index))) return false;
	}
	return true;
}

export function trimEndIndex(text: string, start: number, end: number): number {
	let trimmed = end;
	while (trimmed > start && isTrimWhitespaceCodeUnit(text.charCodeAt(trimmed - 1))) {
		trimmed--;
	}
	return trimmed;
}

function trimTrailingSpaces(text: string, start: number, end: number): number {
	let trimmed = end;
	while (trimmed > start && text.charCodeAt(trimmed - 1) === 0x20) {
		trimmed--;
	}
	return trimmed;
}

export function wrapPlainAsciiLine(
	line: string,
	width: number,
	onLine?: (start: number, end: number) => void,
): string[] {
	const wrapped: string[] = [];
	const length = line.length;
	let rowStart = -1;
	let rowEnd = -1;
	let currentWidth = 0;
	let p = 0;

	while (p < length) {
		const isSpace = line.charCodeAt(p) === 0x20;
		let q = p + 1;
		if (isSpace) {
			while (q < length && line.charCodeAt(q) === 0x20) q++;
		} else {
			while (q < length && line.charCodeAt(q) !== 0x20) q++;
		}
		const tokenWidth = q - p;

		if (tokenWidth > width && !isSpace) {
			if (rowStart >= 0) {
				const trimmedEnd = trimTrailingSpaces(line, rowStart, rowEnd);
				wrapped.push(line.slice(rowStart, trimmedEnd));
				onLine?.(rowStart, trimmedEnd);
				rowStart = -1;
				rowEnd = -1;
				currentWidth = 0;
			}
			let cursor = p;
			while (q - cursor > width) {
				wrapped.push(line.slice(cursor, cursor + width));
				onLine?.(cursor, cursor + width);
				cursor += width;
			}
			rowStart = cursor;
			rowEnd = q;
			currentWidth = q - cursor;
			p = q;
			continue;
		}

		if (currentWidth + tokenWidth > width && currentWidth > 0) {
			const trimmedEnd = trimTrailingSpaces(line, rowStart, rowEnd);
			wrapped.push(line.slice(rowStart, trimmedEnd));
			onLine?.(rowStart, trimmedEnd);
			if (isSpace) {
				rowStart = -1;
				rowEnd = -1;
				currentWidth = 0;
			} else {
				rowStart = p;
				rowEnd = q;
				currentWidth = tokenWidth;
			}
		} else {
			if (rowStart < 0) rowStart = p;
			rowEnd = q;
			currentWidth += tokenWidth;
		}
		p = q;
	}

	if (rowStart >= 0) {
		const trimmedEnd = trimTrailingSpaces(line, rowStart, rowEnd);
		wrapped.push(line.slice(rowStart, trimmedEnd));
		onLine?.(rowStart, trimmedEnd);
	}
	return wrapped.length > 0 ? wrapped : [""];
}
