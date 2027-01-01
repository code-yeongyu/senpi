export type PyFStringScan =
	| { readonly kind: "unsafe" }
	| { readonly kind: "ok"; readonly stripped: string; readonly expressions: readonly string[] };

interface StringHeader {
	readonly quote: string;
	readonly isFString: boolean;
	readonly bodyStart: number;
}

function matchStringHeader(code: string, index: number): StringHeader | undefined {
	let cursor = index;
	let isFString = false;
	while (cursor < code.length && cursor - index < 3) {
		const ch = code[cursor];
		if (ch === "f" || ch === "F") {
			isFString = true;
			cursor += 1;
		} else if (ch === "r" || ch === "R" || ch === "b" || ch === "B" || ch === "u" || ch === "U") {
			cursor += 1;
		} else {
			break;
		}
	}
	const q = code[cursor];
	if (q !== '"' && q !== "'") return undefined;
	if (cursor > index && index > 0 && /[A-Za-z0-9_]/u.test(code[index - 1] ?? "")) return undefined;
	const triple = code.slice(cursor, cursor + 3) === q.repeat(3);
	const quote = triple ? q.repeat(3) : q;
	return { quote, isFString, bodyStart: cursor + quote.length };
}

function skipPlainString(code: string, header: StringHeader): number {
	const { quote, bodyStart } = header;
	const singleLine = quote.length === 1;
	let i = bodyStart;
	while (i < code.length) {
		if (code.startsWith(quote, i)) return i + quote.length;
		const ch = code[i];
		if (singleLine && ch === "\n") return -1;
		if (ch === "\\" && i + 1 < code.length) {
			i += 2;
			continue;
		}
		i += 1;
	}
	return -1;
}

function extractInterpolation(
	code: string,
	openBrace: number,
	outerQuote: string,
	singleLine: boolean,
): { readonly expr: string; readonly next: number } | undefined {
	let i = openBrace + 1;
	let depth = 0;
	let quote: string | undefined;
	let exprEnd = -1;
	while (i < code.length) {
		const ch = code[i];
		if (exprEnd !== -1) {
			if (ch === "}") {
				return { expr: code.slice(openBrace + 1, exprEnd).trim(), next: i + 1 };
			}
			if (ch === "{" || ch === "#" || (singleLine && ch === "\n") || code.startsWith(outerQuote, i)) {
				return undefined;
			}
			i += 1;
			continue;
		}
		if (quote !== undefined) {
			if (ch === "\\" && i + 1 < code.length) {
				i += 2;
				continue;
			}
			if (code.startsWith(quote, i)) {
				i += quote.length;
				quote = undefined;
				continue;
			}
			i += 1;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = code.slice(i, i + 3) === ch.repeat(3) ? ch.repeat(3) : ch;
			i += quote.length;
			continue;
		}
		if (ch === "{" || ch === "#" || (singleLine && ch === "\n")) return undefined;
		if (ch === "(" || ch === "[") {
			depth += 1;
			i += 1;
			continue;
		}
		if (ch === ")" || ch === "]") {
			if (depth === 0) return undefined;
			depth -= 1;
			i += 1;
			continue;
		}
		if (depth === 0 && ch === "}") {
			return { expr: code.slice(openBrace + 1, i).trim(), next: i + 1 };
		}
		if (depth === 0 && (ch === ":" || (ch === "!" && code[i + 1] !== "="))) {
			exprEnd = i;
		}
		if (
			depth === 0 &&
			exprEnd === -1 &&
			ch === "=" &&
			code[i + 1] !== "=" &&
			code[i - 1] !== "!" &&
			code[i - 1] !== "<" &&
			code[i - 1] !== ">"
		) {
			const after = code.slice(i + 1).trimStart();
			if (after.startsWith("}") || after.startsWith(":") || after.startsWith("!")) {
				exprEnd = i;
			}
		}
		i += 1;
	}
	return undefined;
}

function scanFString(code: string, header: StringHeader, expressions: string[]): number {
	const { quote, bodyStart } = header;
	const singleLine = quote.length === 1;
	let i = bodyStart;
	while (i < code.length) {
		if (code.startsWith(quote, i)) return i + quote.length;
		const ch = code[i];
		if (singleLine && ch === "\n") return -1;
		if (ch === "\\" && i + 1 < code.length) {
			const nextChar = code[i + 1];
			i += nextChar === "{" || nextChar === "}" ? 1 : 2;
			continue;
		}
		if (ch === "{") {
			if (code[i + 1] === "{") {
				i += 2;
				continue;
			}
			const extracted = extractInterpolation(code, i, quote, singleLine);
			if (extracted === undefined || extracted.expr === "") return -1;
			expressions.push(extracted.expr);
			i = extracted.next;
			continue;
		}
		if (ch === "}") {
			if (code[i + 1] === "}") {
				i += 2;
				continue;
			}
			return -1;
		}
		i += 1;
	}
	return -1;
}

export function scanPyStringsAndFStrings(code: string): PyFStringScan {
	const expressions: string[] = [];
	let stripped = "";
	let i = 0;
	while (i < code.length) {
		const ch = code[i];
		if (ch === "#") {
			const nl = code.indexOf("\n", i);
			if (nl === -1) break;
			stripped += "\n";
			i = nl + 1;
			continue;
		}
		const header = matchStringHeader(code, i);
		if (header !== undefined) {
			const next = header.isFString ? scanFString(code, header, expressions) : skipPlainString(code, header);
			if (next === -1) return { kind: "unsafe" };
			stripped += '""';
			i = next;
			continue;
		}
		stripped += ch;
		i += 1;
	}
	return { kind: "ok", stripped, expressions };
}
