import {
	decodeArgumentEntries,
	decodeTextList,
	isPhaseRecord,
	isRecord,
	isTodoOperation,
	parseJsonText,
	type TodoPhaseSpec,
} from "./todo-call-decode.ts";
import { type DecodedPhaseList, decodePhaseList } from "./todo-call-decode-phases.ts";
import type { TodoOperation } from "./todo-types.ts";

function textsOfField(field: TodoReadField): readonly string[] {
	return field.kind === "texts" || field.kind === "phases" ? field.texts : [];
}

export type TodoReadField =
	| { readonly kind: "absent" }
	| { readonly kind: "empty" }
	| { readonly kind: "taskless" }
	| { readonly kind: "texts"; readonly texts: readonly string[]; readonly fromArray: boolean }
	| { readonly kind: "phases"; readonly phases: readonly TodoPhaseSpec[]; readonly texts: readonly string[] }
	| { readonly kind: "invalid"; readonly reason: string };

export type TodoReadAlias = {
	readonly name: "init" | "append";
	readonly value: TodoReadField;
};

export type TodoCallRead = {
	readonly argumentIssue?: string;
	readonly op?: TodoOperation;
	readonly opIssue?: string;
	readonly phase?: string;
	readonly phaseIssue?: string;
	/** `task` was sent as a blank string (so it reads as absent). */
	readonly blankTask: boolean;
	/** `phase` was sent as a blank string (so it reads as absent). */
	readonly blankPhase: boolean;
	readonly task: TodoReadField;
	readonly items: TodoReadField;
	readonly list: TodoReadField;
	readonly alias?: TodoReadAlias;
	readonly aliasIssue?: string;
	readonly notes: readonly string[];
};

function isBlankString(value: unknown): boolean {
	return typeof value === "string" && value.trim() === "";
}

function absent(): TodoReadField {
	return { kind: "absent" };
}
function fromListDecode(decoded: DecodedPhaseList): TodoReadField {
	switch (decoded.kind) {
		case "empty":
			return { kind: "empty" };
		case "taskless":
			return { kind: "taskless" };
		case "phases":
			return { kind: "phases", phases: decoded.phases, texts: decoded.texts };
		case "invalid":
			return { kind: "invalid", reason: decoded.reason };
	}
}

function readTaskField(value: unknown, notes: string[]): TodoReadField {
	if (value === undefined || value === null) return absent();
	if (typeof value === "string") {
		return value.trim() === "" ? absent() : { kind: "texts", texts: [value], fromArray: false };
	}
	if (Array.isArray(value)) {
		const decoded = decodeTextList(value, "task", notes);
		if (decoded.kind === "texts") return { kind: "texts", texts: decoded.texts, fromArray: true };
		return decoded.kind === "absent" ? absent() : decoded;
	}
	if (isRecord(value)) {
		const decoded = decodeTextList([value], "task", notes);
		if (decoded.kind === "texts") return { kind: "texts", texts: decoded.texts, fromArray: false };
		return decoded.kind === "absent" ? absent() : decoded;
	}
	return { kind: "invalid", reason: '"task" must hold task text or a list of task texts.' };
}

function readPhasedField(value: unknown, field: string, notes: string[]): TodoReadField {
	if (value === undefined || value === null) return absent();
	if (typeof value === "string" && value.trim() === "") return absent();
	let candidate: unknown = value;
	if (typeof candidate === "string") {
		const parsed = parseJsonText(candidate);
		if (parsed !== undefined) candidate = parsed;
	}
	if (Array.isArray(candidate) && candidate.some((entry) => isPhaseRecord(entry))) {
		if (!candidate.every((entry) => isPhaseRecord(entry))) {
			return { kind: "invalid", reason: `"${field}" mixes task texts with phase entries.` };
		}
		return fromListDecode(decodePhaseList(candidate, field, notes));
	}
	if (isRecord(candidate) && isPhaseRecord(candidate)) {
		return fromListDecode(decodePhaseList([candidate], field, notes));
	}
	if (isRecord(candidate) && Object.keys(candidate).length === 1 && "list" in candidate) {
		return fromListDecode(decodePhaseList(candidate, field, notes));
	}
	const decoded = decodeTextList(candidate, field, notes);
	if (decoded.kind === "texts") return { kind: "texts", texts: decoded.texts, fromArray: Array.isArray(candidate) };
	return decoded.kind === "absent" ? absent() : decoded;
}

function readListField(value: unknown, notes: string[]): TodoReadField {
	if (value === undefined || value === null) return absent();
	if (typeof value === "string" && value.trim() === "") return absent();
	return fromListDecode(decodePhaseList(value, "list", notes));
}

function readAliasValue(value: unknown, name: "init" | "append", notes: string[]): TodoReadField {
	const field = readPhasedField(value, name, notes);
	if (field.kind === "empty") return absent();
	return field;
}

export function readTodoCall(rawArgs: unknown): TodoCallRead {
	const notes: string[] = [];
	const entries = decodeArgumentEntries(rawArgs, notes);
	if (entries === undefined) {
		return {
			argumentIssue: "todo arguments must be a JSON object.",
			blankTask: false,
			blankPhase: false,
			task: absent(),
			items: absent(),
			list: absent(),
			notes: [...new Set(notes)],
		};
	}
	const readRaw = (name: string): unknown => {
		let found: unknown;
		for (const [key, value] of entries) if (key === name) found = value;
		return found;
	};
	let op: TodoOperation | undefined;
	let opIssue: string | undefined;
	let punctCandidate: TodoOperation | undefined;
	const rawOp = readRaw("op");
	if (rawOp !== undefined && rawOp !== null) {
		if (typeof rawOp !== "string") {
			opIssue = '"op" must be one of init, start, done, rm, drop, append, view.';
		} else if (rawOp.trim() !== "") {
			if (isTodoOperation(rawOp)) op = rawOp;
			else {
				const stripped = rawOp.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
				if (isTodoOperation(stripped)) punctCandidate = stripped;
				else opIssue = `Invalid "op" ${JSON.stringify(rawOp)}: use init, start, done, rm, drop, append or view.`;
			}
		}
	}
	let phase: string | undefined;
	let phaseIssue: string | undefined;
	const rawPhase = readRaw("phase");
	if (rawPhase !== undefined && rawPhase !== null) {
		if (typeof rawPhase !== "string") phaseIssue = '"phase" must be a string.';
		else if (rawPhase.trim() !== "") phase = rawPhase;
	}
	const rawTask = readRaw("task");
	const task = readTaskField(rawTask, notes);
	const items = readPhasedField(readRaw("items"), "items", notes);
	const list = readListField(readRaw("list"), notes);
	const initAlias = readAliasValue(readRaw("init"), "init", notes);
	const appendAlias = readAliasValue(readRaw("append"), "append", notes);
	if (punctCandidate !== undefined && opIssue === undefined) {
		const carriesTarget =
			phase !== undefined ||
			textsOfField(task).length > 0 ||
			textsOfField(items).length > 0 ||
			textsOfField(list).length > 0 ||
			textsOfField(initAlias).length > 0 ||
			textsOfField(appendAlias).length > 0 ||
			list.kind === "empty" ||
			list.kind === "taskless";
		const needsTarget =
			punctCandidate === "rm" ||
			punctCandidate === "done" ||
			punctCandidate === "drop" ||
			punctCandidate === "start";
		if (!needsTarget || carriesTarget) {
			op = punctCandidate;
			notes.push(`**DECODED "op" ${JSON.stringify(rawOp)} AS ${punctCandidate}.**`);
		} else {
			opIssue = `Invalid "op" ${JSON.stringify(rawOp)}: use init, start, done, rm, drop, append or view.`;
		}
	}
	let alias: TodoReadAlias | undefined;
	let aliasIssue: string | undefined;
	const hasInitAlias = initAlias.kind !== "absent" && initAlias.kind !== "empty";
	const hasAppendAlias = appendAlias.kind !== "absent" && appendAlias.kind !== "empty";
	if (hasInitAlias && hasAppendAlias) aliasIssue = 'both "init" and "append" were supplied as items aliases.';
	else if (hasInitAlias) alias = { name: "init", value: initAlias };
	else if (hasAppendAlias) alias = { name: "append", value: appendAlias };
	return {
		op,
		opIssue,
		phase,
		phaseIssue,
		blankTask: isBlankString(rawTask),
		blankPhase: isBlankString(rawPhase),
		task,
		items,
		list,
		alias,
		aliasIssue,
		notes: [...new Set(notes)],
	};
}
