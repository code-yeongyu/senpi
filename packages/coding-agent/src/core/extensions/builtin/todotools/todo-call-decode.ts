import type { TodoOperation } from "./todo-types.ts";

export type TodoPhaseSpec = {
	readonly phase: string;
	readonly items: readonly string[];
};

export type DecodedTexts =
	| { readonly kind: "texts"; readonly texts: readonly string[]; readonly fromArray: boolean }
	| { readonly kind: "absent" }
	| { readonly kind: "invalid"; readonly reason: string };

const MARKUP_RE = /<\/?arg_(?:key|value)>/;
const MARKUP_SPLIT = /(?:<\/?arg_(?:key|value)>)+/;

function isKnownField(value: string): boolean {
	switch (value) {
		case "op":
		case "list":
		case "task":
		case "phase":
		case "items":
		case "init":
		case "append":
			return true;
		default:
			return false;
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isTodoOperation(value: string): value is TodoOperation {
	switch (value) {
		case "init":
		case "start":
		case "done":
		case "rm":
		case "drop":
		case "append":
		case "view":
			return true;
		default:
			return false;
	}
}

function taskField(entry: Record<string, unknown>): { readonly present: boolean; readonly value?: string } {
	for (const key of ["content", "task", "text"]) {
		const value = entry[key];
		if (typeof value === "string") return { present: true, value };
	}
	return { present: false };
}

export function isPhaseRecord(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	if ("items" in value) return true;
	return typeof value.phase === "string" && !taskField(value).present;
}

export type TaskEntry =
	| { readonly kind: "ok"; readonly text?: string; readonly decoded: boolean }
	| { readonly kind: "invalid" };

export function decodeTaskEntry(entry: unknown): TaskEntry {
	if (typeof entry === "string") {
		return entry.trim() === "" ? { kind: "ok", decoded: false } : { kind: "ok", text: entry, decoded: false };
	}
	if (isRecord(entry) && !isPhaseRecord(entry)) {
		const field = taskField(entry);
		if (field.present) {
			if (field.value === undefined || field.value.trim() === "") return { kind: "ok", decoded: true };
			return { kind: "ok", text: field.value, decoded: true };
		}
	}
	return { kind: "invalid" };
}

/** Parses text that looks like JSON (an array, object or string literal); undefined when it is not JSON. */
export function parseJsonText(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed.startsWith("[") && !trimmed.startsWith("{") && !trimmed.startsWith('"')) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return parsed;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function stripMarkup(text: string): string {
	return text.replace(new RegExp(MARKUP_SPLIT.source, "g"), "");
}

type RawPair = readonly [string, unknown];

function decodeLeakedPair(key: string, value: unknown, notes: string[]): RawPair[] {
	const hasKeyMarkup = MARKUP_RE.test(key);
	const hasValueMarkup = typeof value === "string" && MARKUP_RE.test(value);
	if (!hasKeyMarkup && !hasValueMarkup) return [[key, value]];
	notes.push("**DECODED LEAKED CALL MARKUP. PASS PLAIN JSON ARGUMENTS.**");
	let decodedKey = key;
	if (hasKeyMarkup) {
		const fragments = key.split(MARKUP_SPLIT).filter((fragment) => fragment !== "");
		decodedKey = fragments.length > 0 ? fragments[fragments.length - 1] : "";
	}
	if (typeof value === "string" && hasValueMarkup) {
		const fragments = value.split(MARKUP_SPLIT);
		const head = (fragments[0] ?? "").trim();
		const rest = fragments.slice(1).join("");
		if (head !== "" && isKnownField(head)) {
			const parsed = parseJsonText(rest);
			return [[head, parsed === undefined ? stripMarkup(rest) : parsed]];
		}
		return [[stripMarkup(decodedKey), stripMarkup(value)]];
	}
	return [[decodedKey, value]];
}

/**
 * Reads the top-level arguments object into raw (key, value) entries, decoding leaked call markup
 * (for example an `init` value of `list</arg_key><arg_value>[...]`) into plain field entries.
 */
export function decodeArgumentEntries(rawArgs: unknown, notes: string[]): RawPair[] | undefined {
	if (!isRecord(rawArgs)) return undefined;
	const rawEntries: RawPair[] = [];
	for (const [key, value] of Object.entries(rawArgs)) rawEntries.push(...decodeLeakedPair(key, value, notes));
	const opIndex = rawEntries.findIndex(([key]) => key === "op");
	if (opIndex >= 0) {
		const opValue = rawEntries[opIndex][1];
		const parsed = typeof opValue === "string" ? parseJsonText(opValue) : undefined;
		if (isRecord(parsed)) {
			notes.push('**DECODED JSON "op" INTO ARGUMENTS. PASS FIELDS AS PLAIN ARGUMENTS.**');
			const merged: RawPair[] = [];
			for (const entry of decodeArgumentEntries(parsed, notes) ?? []) merged.push(entry);
			for (const [key, value] of rawEntries) if (key !== "op" && value !== undefined) merged.push([key, value]);
			return merged;
		}
		if (typeof parsed === "string") {
			notes.push('**DECODED JSON "op" STRING. PASS op AS A PLAIN STRING.**');
			const replaced = [...rawEntries];
			replaced[opIndex] = ["op", parsed];
			return replaced;
		}
	}
	return rawEntries;
}

function decodeTaskArray(entries: readonly unknown[], field: string, notes: string[]): DecodedTexts {
	const texts: string[] = [];
	let objects = 0;
	for (const entry of entries) {
		const decoded = decodeTaskEntry(entry);
		if (decoded.kind === "invalid")
			return { kind: "invalid", reason: `"${field}" holds a value that is not a task text.` };
		if (decoded.decoded) objects += 1;
		if (decoded.text !== undefined) texts.push(decoded.text);
	}
	if (objects > 0) notes.push(`**DECODED ${objects} "${field}" OBJECT ENTRIES AS TASK TEXT.**`);
	if (texts.length === 0) return { kind: "absent" };
	return { kind: "texts", texts, fromArray: true };
}

export function decodeTextList(value: unknown, field: string, notes: string[]): DecodedTexts {
	if (value === undefined || value === null) return { kind: "absent" };
	if (typeof value === "string") {
		if (value.trim() === "") return { kind: "absent" };
		const parsed = parseJsonText(value);
		if (Array.isArray(parsed)) {
			notes.push(`**DECODED JSON "${field}" STRING AS AN ARRAY.**`);
			const decoded = decodeTaskArray(parsed, field, notes);
			if (decoded.kind === "texts") return { kind: "texts", texts: decoded.texts, fromArray: false };
			return decoded;
		}
		notes.push(`**DECODED "${field}" STRING AS ONE TASK.**`);
		return { kind: "texts", texts: [value], fromArray: false };
	}
	if (Array.isArray(value)) return decodeTaskArray(value, field, notes);
	if (isRecord(value) && taskField(value).present) {
		const decoded = decodeTaskArray([value], field, notes);
		return decoded.kind === "texts" ? { kind: "texts", texts: decoded.texts, fromArray: false } : decoded;
	}
	return { kind: "invalid", reason: `"${field}" must hold task texts.` };
}
