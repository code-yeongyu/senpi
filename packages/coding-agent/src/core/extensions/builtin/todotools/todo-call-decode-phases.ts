import { decodeTaskEntry, isPhaseRecord, isRecord, parseJsonText, type TodoPhaseSpec } from "./todo-call-decode.ts";
import { DEFAULT_INIT_PHASE } from "./todo-types.ts";

export type DecodedPhaseList =
	| { readonly kind: "empty" }
	| { readonly kind: "taskless" }
	| { readonly kind: "phases"; readonly phases: readonly TodoPhaseSpec[]; readonly texts: readonly string[] }
	| { readonly kind: "invalid"; readonly reason: string };

/**
 * Decodes a phased list (`list`, or phase records in `items` and the aliases): JSON text, wrapper
 * arrays and `{ list }` objects, nested phases promoted to the top, phase-less tasks named by default.
 */
export function decodePhaseList(value: unknown, field: string, notes: string[]): DecodedPhaseList {
	let current: unknown = value;
	if (typeof current === "string") {
		if (current.trim() === "") return { kind: "empty" };
		const parsed = parseJsonText(current);
		if (parsed === undefined) return { kind: "invalid", reason: `"${field}" is a string that is not JSON.` };
		current = parsed;
		notes.push(`**DECODED JSON "${field}" STRING.**`);
	}
	let wrapped = false;
	for (let depth = 0; depth < 3; depth += 1) {
		if (Array.isArray(current) && current.length > 0 && current.every((entry) => Array.isArray(entry))) {
			current = current.flat();
			wrapped = true;
			notes.push(`**DECODED WRAPPED "${field}" ARRAY.**`);
			continue;
		}
		if (isRecord(current) && Object.keys(current).length === 1 && "list" in current) {
			current = current.list;
			wrapped = true;
			notes.push(`**DECODED "${field}" OBJECT WRAPPER.**`);
			continue;
		}
		break;
	}
	if (!Array.isArray(current)) return { kind: "invalid", reason: `"${field}" must be an array of phases.` };
	if (current.length === 0) {
		if (wrapped) return { kind: "invalid", reason: `"${field}" wrapper holds an empty list.` };
		return { kind: "empty" };
	}
	return decodePhaseEntries(current, field, notes);
}

type PendingPhase = { phase?: string; items: string[] };

function decodePhaseEntries(input: readonly unknown[], field: string, notes: string[]): DecodedPhaseList {
	const usedNames = new Set<string>();
	for (const entry of input) {
		if (isPhaseRecord(entry) && typeof entry.phase === "string" && entry.phase.trim() !== "")
			usedNames.add(entry.phase);
	}
	const besidePhases = input.some((entry) => isPhaseRecord(entry));
	const pending: PendingPhase[] = [];
	let strays = 0;
	let synthetic: PendingPhase | undefined;
	let dropped = 0;
	let named = 0;
	let objects = 0;
	let promoted = 0;
	let mixed = false;
	const queue: unknown[] = [...input];
	let index = 0;
	while (index < queue.length) {
		const entry = queue[index];
		index += 1;
		if (!isPhaseRecord(entry)) {
			const decoded = decodeTaskEntry(entry);
			if (decoded.kind === "invalid") {
				return { kind: "invalid", reason: `"${field}" holds an entry that is neither a phase nor a task.` };
			}
			if (besidePhases) {
				if (decoded.text !== undefined) strays += 1;
				continue;
			}
			if (decoded.decoded) objects += 1;
			if (decoded.text !== undefined) {
				if (synthetic === undefined) {
					synthetic = { items: [] };
					pending.push(synthetic);
				}
				synthetic.items.push(decoded.text);
			}
			continue;
		}
		const rawPhase = typeof entry.phase === "string" && entry.phase.trim() !== "" ? entry.phase : undefined;
		let rawItems: unknown = entry.items;
		if (typeof rawItems === "string") {
			const parsed = parseJsonText(rawItems);
			if (!Array.isArray(parsed)) {
				return { kind: "invalid", reason: `"${field}" phase "${entry.phase ?? ""}" has unreadable items.` };
			}
			rawItems = parsed;
			notes.push(`**DECODED JSON "${field}" PHASE ITEMS.**`);
		}
		if (rawItems === undefined) rawItems = [];
		if (!Array.isArray(rawItems)) {
			return { kind: "invalid", reason: `"${field}" phase "${entry.phase ?? ""}" has items that are not an array.` };
		}
		const nested = rawItems.filter(isPhaseRecord);
		if (nested.length > 0) {
			if (nested.length === rawItems.length) {
				promoted += nested.length;
				queue.splice(index, 0, ...nested);
				continue;
			}
			mixed = true;
			continue;
		}
		const items: string[] = [];
		for (const item of rawItems) {
			const decoded = decodeTaskEntry(item);
			if (decoded.kind === "invalid") {
				return {
					kind: "invalid",
					reason: `"${field}" phase "${entry.phase ?? ""}" holds an item that is not a task text.`,
				};
			}
			if (decoded.decoded) objects += 1;
			if (decoded.text !== undefined) items.push(decoded.text);
		}
		if (items.length === 0) {
			dropped += 1;
			continue;
		}
		pending.push({ phase: rawPhase, items });
	}
	if (mixed) return { kind: "invalid", reason: `"${field}" mixes task texts with nested phase entries in one phase.` };
	const phases: TodoPhaseSpec[] = [];
	for (const entry of pending) {
		if (entry.items.length === 0) continue;
		let name = entry.phase;
		if (name === undefined) {
			name = nextDefaultName(usedNames);
			usedNames.add(name);
			named += 1;
		}
		phases.push({ phase: name, items: entry.items });
	}
	if (promoted > 0) notes.push(`**DECODED ${promoted} NESTED "${field}" PHASES TO TOP LEVEL.**`);
	if (objects > 0) notes.push(`**DECODED ${objects} "${field}" OBJECT ENTRIES AS TASK TEXT.**`);
	if (strays > 0) {
		notes.push(
			`**IGNORED ${strays} STRAY "${field}" ${strays === 1 ? "ENTRY" : "ENTRIES"} BESIDE PHASES. PUT TASKS IN A PHASE'S items.**`,
		);
	}
	if (dropped > 0) notes.push(`**DROPPED ${dropped} EMPTY "${field}" ${dropped === 1 ? "PHASE" : "PHASES"}.**`);
	if (named > 0) {
		notes.push(
			`**NAMED ${named} "${field}" ${named === 1 ? "ENTRY" : "ENTRIES"} WITHOUT phase: ${JSON.stringify(DEFAULT_INIT_PHASE)}. PASS phase.**`,
		);
	}
	if (phases.length === 0) return { kind: "taskless" };
	return { kind: "phases", phases, texts: phases.flatMap((phase) => phase.items) };
}

function nextDefaultName(used: ReadonlySet<string>): string {
	let counter = 1;
	let name = DEFAULT_INIT_PHASE;
	while (used.has(name)) {
		counter += 1;
		name = `${DEFAULT_INIT_PHASE} ${counter}`;
	}
	return name;
}
