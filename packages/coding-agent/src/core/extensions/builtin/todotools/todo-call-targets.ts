import type { RecoveryCall } from "./todo-call-command.ts";
import type { TodoCallRead, TodoReadField } from "./todo-call-read.ts";
import { matchPhase, matchTask } from "./todo-near-match.ts";
import type { TodoPhase } from "./todo-types.ts";

export function textsOfField(field: TodoReadField): readonly string[] {
	if (field.kind === "texts" || field.kind === "phases") return field.texts;
	return [];
}

export function fieldHasData(field: TodoReadField): boolean {
	return field.kind === "texts" || field.kind === "phases";
}

type Collected = {
	readonly texts: readonly string[];
};

export function uniquePreservingOrder(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

function strayNote(notes: string[], used: readonly string[], extras: readonly string[], op: string): void {
	if (extras.length === 0) return;
	notes.push(
		`**IGNORED STRAY ${extras.join(", ")} ON ${op}: USED ${used.join(", ")}. PASS ${used.join(", ")} ONLY.**`,
	);
}

export function collectTargets(read: TodoCallRead, notes: string[], op: string): Collected {
	const taskTexts = textsOfField(read.task);
	const itemsTexts = textsOfField(read.items);
	const listTexts = textsOfField(read.list);
	const aliasTexts = read.alias === undefined ? [] : textsOfField(read.alias.value);
	const extras: string[] = [];
	if (read.phase !== undefined || read.phaseIssue !== undefined) extras.push("phase");
	if (taskTexts.length > 0) {
		const otherExtras = [...extras];
		if (fieldHasData(read.items)) otherExtras.push("items");
		if (fieldHasData(read.list)) otherExtras.push("list");
		if (fieldHasData(read.alias?.value ?? { kind: "absent" })) otherExtras.push(read.alias?.name ?? "alias");
		strayNote(notes, ["task"], otherExtras, op);
		if (read.task.kind === "texts" && read.task.fromArray) notes.push('**DECODED "task" ARRAY AS TASKS.**');
		return {
			texts: uniquePreservingOrder(taskTexts),
		};
	}
	const sources: Array<{ readonly name: string; readonly texts: readonly string[] }> = [];
	if (itemsTexts.length > 0) sources.push({ name: "items", texts: itemsTexts });
	if (listTexts.length > 0) sources.push({ name: "list", texts: listTexts });
	if (aliasTexts.length > 0) sources.push({ name: read.alias?.name ?? "alias", texts: aliasTexts });
	if (sources.length === 0) return { texts: [] };
	strayNote(
		notes,
		sources.map((source) => source.name),
		extras,
		op,
	);
	for (const source of sources) {
		if (source.name === "items") notes.push('**"items" READ AS TASKS. PASS "task".**');
		else if (source.name === "list") notes.push('**"list" READ AS TASKS. PASS "task".**');
		else notes.push(`**"${source.name}" READ AS TASKS. PASS "task".**`);
	}
	return {
		texts: uniquePreservingOrder(sources.flatMap((source) => source.texts)),
	};
}

function missingTaskReason(current: readonly TodoPhase[], text: string, suggestion: string | undefined): string {
	if (/^task-\d+$/.test(text)) {
		return `Task ${JSON.stringify(text)} not found. Tasks are referenced by content, not by IDs: pass the task's full text from the previous result.`;
	}
	const total = current.reduce((sum, phase) => sum + phase.tasks.length, 0);
	const hint = total === 0 ? " (todo list is empty: was it replaced or not yet created?)" : "";
	const suggest = suggestion === undefined ? "" : ` Did you mean ${JSON.stringify(suggestion)}?`;
	return `Task ${JSON.stringify(text)} not found${hint}.${suggest}`;
}

type Resolution = {
	readonly content?: string;
	readonly failure?: string;
	readonly recovery?: RecoveryCall;
};

export function resolveTaskText(
	current: readonly TodoPhase[],
	text: string,
	op: "start" | "done" | "drop" | "rm",
	near: boolean,
	notes: string[],
): Resolution {
	const match = matchTask(current, text, { near, nearOpenOnly: op === "start" });
	if (match.kind === "exact") return { content: match.content };
	if (match.kind === "near") {
		notes.push(`**MATCHED ${JSON.stringify(match.content)} (NEAR). COPY EXACT TEXT.**`);
		return { content: match.content };
	}
	if (match.kind === "ambiguous-exact") {
		const phases = match.phases.map((name) => JSON.stringify(name)).join(", ");
		return {
			failure: `Task ${JSON.stringify(text)} is ambiguous: duplicate task text exists in phases ${phases}. Use /todo edit to make the task text unique.`,
		};
	}
	if (match.kind === "ambiguous-near") {
		const listed = match.candidates.map((candidate) => JSON.stringify(candidate)).join(", ");
		return {
			failure: `Task ${JSON.stringify(text)} is close to several tasks (${listed}); pass the exact text.`,
			recovery: { op, task: match.candidates[0] },
		};
	}
	return {
		failure: missingTaskReason(current, text, match.suggestion),
		recovery: match.suggestion === undefined ? undefined : { op, task: match.suggestion },
	};
}

type PhaseResolution = {
	readonly name?: string;
	readonly failure?: string;
	readonly recovery?: RecoveryCall;
};

export function resolvePhaseName(
	current: readonly TodoPhase[],
	name: string,
	op: "done" | "drop" | "rm",
	near: boolean,
	notes: string[],
): PhaseResolution {
	const match = matchPhase(current, name, { near });
	if (match.kind === "exact") return { name: match.name };
	if (match.kind === "near") {
		notes.push(`**MATCHED PHASE ${JSON.stringify(match.name)} (NEAR). COPY EXACT NAME.**`);
		return { name: match.name };
	}
	if (match.kind === "ambiguous") {
		return {
			failure: `Phase ${JSON.stringify(name)} is ambiguous: duplicate phase names exist (${match.names.map((entry) => JSON.stringify(entry)).join(", ")}). Use /todo edit to make the phase name unique.`,
		};
	}
	if (match.kind === "ambiguous-near") {
		const listed = match.names.map((entry) => JSON.stringify(entry)).join(", ");
		return {
			failure: `Phase ${JSON.stringify(name)} is close to several phases (${listed}); pass the exact name.`,
			recovery: { op, phase: match.names[0] },
		};
	}
	const suggest = match.suggestion === undefined ? "" : ` Did you mean ${JSON.stringify(match.suggestion)}?`;
	return {
		failure: `Phase ${JSON.stringify(name)} not found.${suggest}`,
		recovery: match.suggestion === undefined ? undefined : { op, phase: match.suggestion },
	};
}

export type AllTargets =
	| { readonly kind: "resolved"; readonly targets: readonly string[] }
	| { readonly kind: "failed"; readonly failure: string; readonly recovery: RecoveryCall };

/** Resolves every named task or none: one failure refuses the whole multi-target call. */
export function resolveAllTexts(
	current: readonly TodoPhase[],
	texts: readonly string[],
	op: "done" | "drop" | "rm",
	notes: string[],
): AllTargets {
	const targets: string[] = [];
	const failures: string[] = [];
	let recovery: RecoveryCall | undefined;
	for (const text of texts) {
		const resolution = resolveTaskText(current, text, op, op !== "rm", notes);
		if (resolution.content !== undefined) targets.push(resolution.content);
		else if (resolution.failure !== undefined) failures.push(resolution.failure);
		if (resolution.recovery !== undefined && recovery === undefined) recovery = resolution.recovery;
	}
	if (failures.length === 0) return { kind: "resolved", targets: uniquePreservingOrder(targets) };
	const fallback: RecoveryCall = targets.length > 0 ? { op, task: targets[0] } : { op: "view" };
	return { kind: "failed", failure: failures.join(" "), recovery: recovery ?? fallback };
}
