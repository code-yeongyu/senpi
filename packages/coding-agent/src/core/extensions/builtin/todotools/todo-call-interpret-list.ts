import { type RecoveryCall, refuseDecision, runDecision, type TodoDecision } from "./todo-call-command.ts";
import type { TodoPhaseSpec } from "./todo-call-decode.ts";
import type { TodoCallRead } from "./todo-call-read.ts";
import { fieldHasData, uniquePreservingOrder } from "./todo-call-targets.ts";
import { nextActionableTask } from "./todo-query.ts";
import { DEFAULT_INIT_PHASE, type TodoPhase } from "./todo-types.ts";

function hasOpenTask(current: readonly TodoPhase[]): boolean {
	return current.some((phase) =>
		phase.tasks.some((task) => task.status === "pending" || task.status === "in_progress"),
	);
}

function currentPhaseName(current: readonly TodoPhase[]): string {
	const active = nextActionableTask(current);
	if (active !== undefined) {
		const phase = current.find((candidate) => candidate.tasks.includes(active));
		if (phase !== undefined) return phase.name;
	}
	return current[current.length - 1]?.name ?? DEFAULT_INIT_PHASE;
}

function canonicalizePhases(entries: readonly TodoPhaseSpec[], notes: string[], label: string): TodoPhaseSpec[] {
	const byName = new Map<string, { phase: string; items: string[] }>();
	const seenTasks = new Set<string>();
	for (const entry of entries) {
		let target = byName.get(entry.phase);
		if (target === undefined) {
			target = { phase: entry.phase, items: [] };
			byName.set(entry.phase, target);
		} else {
			notes.push(`**MERGED DUPLICATE PHASE ${JSON.stringify(entry.phase)} IN "${label}".**`);
		}
		for (const content of entry.items) {
			if (seenTasks.has(content)) {
				notes.push(`**KEPT FIRST DUPLICATE TASK ${JSON.stringify(content)} IN "${label}".**`);
				continue;
			}
			seenTasks.add(content);
			target.items.push(content);
		}
	}
	return [...byName.values()]
		.filter((entry) => entry.items.length > 0)
		.map((entry) => ({ phase: entry.phase, items: entry.items }));
}

function collectNewEntryItems(entries: readonly TodoPhaseSpec[], current: readonly TodoPhase[]): TodoPhaseSpec[] {
	const existing = new Set<string>();
	for (const phase of current) for (const task of phase.tasks) existing.add(task.content);
	const out: TodoPhaseSpec[] = [];
	for (const entry of entries) {
		const fresh: string[] = [];
		for (const content of entry.items) {
			if (existing.has(content)) continue;
			existing.add(content);
			fresh.push(content);
		}
		if (fresh.length > 0) out.push({ phase: entry.phase, items: fresh });
	}
	return out;
}

function appendRecovery(phase: string | undefined, items: readonly string[]): RecoveryCall {
	return phase === undefined ? { op: "append", items } : { op: "append", phase, items };
}

function taskAsListRefusal(taskTexts: readonly string[], phase: string | undefined): TodoDecision {
	const recovery = appendRecovery(phase, taskTexts);
	return refuseDecision(
		`"init" with only "task" needs a list with no open task; open tasks remain. Pass a non-empty "list" or "items" to replace the list, or append the task.`,
		[recovery, { op: "view" }],
	);
}

export function interpretInit(read: TodoCallRead, current: readonly TodoPhase[], notes: string[]): TodoDecision {
	if (read.list.kind === "invalid") return refuseDecision(read.list.reason, [{ op: "view" }]);
	if (read.aliasIssue !== undefined) return refuseDecision(`"init" got ${read.aliasIssue}`, [{ op: "view" }]);
	if (read.alias?.name === "append" && fieldHasData(read.alias.value)) {
		return refuseDecision('"op" is init but the "append" items alias was supplied; use one shape.', [{ op: "view" }]);
	}
	if (read.list.kind !== "phases") {
		if (read.items.kind === "invalid") return refuseDecision(read.items.reason, [{ op: "view" }]);
		if (read.task.kind === "invalid") return refuseDecision(read.task.reason, [{ op: "view" }]);
		if (read.alias?.value.kind === "invalid") return refuseDecision(read.alias.value.reason, [{ op: "view" }]);
		if (read.phaseIssue !== undefined) return refuseDecision(read.phaseIssue, [{ op: "view" }]);
	}
	const listPhases = read.list.kind === "phases" ? read.list.phases : undefined;
	const itemsPhases = read.items.kind === "phases" ? read.items.phases : undefined;
	const aliasValue = read.alias?.value;
	const aliasPhases = aliasValue?.kind === "phases" ? aliasValue.phases : undefined;
	const aliasTexts = aliasValue?.kind === "texts" ? aliasValue.texts : undefined;
	const itemsTexts = read.items.kind === "texts" ? read.items.texts : undefined;
	const taskTexts = read.task.kind === "texts" ? read.task.texts : undefined;
	if (listPhases !== undefined) {
		const extras: string[] = [];
		if (fieldHasData(read.task)) extras.push("task");
		if (read.phase !== undefined) extras.push("phase");
		if (fieldHasData(read.items)) extras.push("items");
		if (aliasValue !== undefined && fieldHasData(aliasValue)) extras.push(read.alias?.name ?? "alias");
		if (extras.length > 0) {
			notes.push(`**IGNORED STRAY ${extras.join(", ")} ON init: USED "list". PASS "list" ONLY.**`);
		}
		return runDecision({ op: "init", phases: canonicalizePhases(listPhases, notes, "list") }, notes);
	}
	if (itemsPhases !== undefined && aliasValue !== undefined && fieldHasData(aliasValue)) {
		return refuseDecision('"init" received tasks in both "items" and an items alias; use one.', [{ op: "view" }]);
	}
	const phaseName = read.phase ?? DEFAULT_INIT_PHASE;
	if (itemsPhases !== undefined) {
		const extras: string[] = [];
		if (fieldHasData(read.task)) extras.push("task");
		if (fieldHasData(read.alias?.value ?? { kind: "absent" })) extras.push(read.alias?.name ?? "alias");
		if (extras.length > 0) notes.push(`**IGNORED STRAY ${extras.join(", ")} ON init: USED "items" PHASES.**`);
		notes.push('**READ "items" PHASE RECORDS AS PHASES. PASS "list".**');
		return runDecision({ op: "init", phases: canonicalizePhases(itemsPhases, notes, "items") }, notes);
	}
	if (aliasPhases !== undefined) {
		const extras: string[] = [];
		if (fieldHasData(read.task)) extras.push("task");
		if (extras.length > 0)
			notes.push(`**IGNORED STRAY ${extras.join(", ")} ON init: USED "${read.alias?.name}" ALIAS.**`);
		notes.push(`**"${read.alias?.name}" READ AS PHASES ALIAS. PASS "list".**`);
		return runDecision({ op: "init", phases: canonicalizePhases(aliasPhases, notes, "alias") }, notes);
	}
	if (itemsTexts !== undefined && aliasTexts !== undefined) {
		return refuseDecision('"init" received tasks in both "items" and an items alias; use one.', [{ op: "view" }]);
	}
	const flatSource: string | undefined =
		itemsTexts !== undefined
			? "items"
			: aliasTexts !== undefined
				? (read.alias?.name ?? "alias")
				: taskTexts !== undefined
					? "task"
					: undefined;
	if (flatSource === undefined) {
		if (read.list.kind === "empty") return runDecision({ op: "init", phases: [] }, notes);
		if (read.list.kind === "taskless") {
			return refuseDecision('"list" has no tasks. Pass at least one task in "items" or put tasks in "list".', [
				{ op: "view" },
			]);
		}
		if (read.phase !== undefined) {
			return refuseDecision('"init" got only "phase"; pass a non-empty "list" or tasks in "items"/"task".', [
				{ op: "view" },
			]);
		}
		return refuseDecision('init needs a non-empty "list" or at least one task in "items" or "task".', [
			{ op: "view" },
		]);
	}
	const flatTexts = itemsTexts ?? aliasTexts ?? taskTexts ?? [];
	if (read.list.kind === "empty") notes.push('**IGNORED EMPTY "list" PAD.**');
	if (itemsTexts === undefined && aliasTexts !== undefined) {
		notes.push(`**"${flatSource}" READ AS ITEMS ALIAS. PASS "items".**`);
	}
	if (flatSource !== "task" && taskTexts !== undefined) {
		notes.push(`**IGNORED STRAY task ON init: USED "${flatSource}". PASS "${flatSource}" ONLY.**`);
	}
	if (flatSource === "task") {
		if (hasOpenTask(current)) return taskAsListRefusal(taskTexts ?? [], read.phase);
		notes.push('**"task" READ AS LIST. PASS "list".**');
	}
	const phases = canonicalizePhases([{ phase: phaseName, items: uniquePreservingOrder(flatTexts) }], notes, "init");
	return runDecision({ op: "init", phases }, notes);
}

export function interpretAppend(read: TodoCallRead, current: readonly TodoPhase[], notes: string[]): TodoDecision {
	if (read.aliasIssue !== undefined) return refuseDecision(`"append" got ${read.aliasIssue}`, [{ op: "view" }]);
	if (read.list.kind === "invalid") return refuseDecision(read.list.reason, [{ op: "view" }]);
	if (read.items.kind === "invalid") return refuseDecision(read.items.reason, [{ op: "view" }]);
	if (read.task.kind === "invalid") return refuseDecision(read.task.reason, [{ op: "view" }]);
	if (read.alias?.value.kind === "invalid") return refuseDecision(read.alias.value.reason, [{ op: "view" }]);
	if (read.alias?.name === "init" && fieldHasData(read.alias.value)) {
		return refuseDecision('"op" is append but the "init" items alias was supplied; use one shape.', [{ op: "view" }]);
	}
	if (read.phaseIssue !== undefined) return refuseDecision(read.phaseIssue, [{ op: "view" }]);
	const listPhases = read.list.kind === "phases" ? read.list.phases : undefined;
	const itemsPhases = read.items.kind === "phases" ? read.items.phases : undefined;
	const aliasPhases = read.alias?.value.kind === "phases" ? read.alias.value.phases : undefined;
	const itemsTexts = read.items.kind === "texts" ? read.items.texts : undefined;
	const taskTexts = read.task.kind === "texts" ? read.task.texts : undefined;
	const aliasTexts = read.alias?.value.kind === "texts" ? read.alias.value.texts : undefined;
	const phased = listPhases ?? itemsPhases ?? aliasPhases;
	if (phased !== undefined) {
		const flatCarriers: string[] = [];
		if (itemsTexts !== undefined) flatCarriers.push("items");
		if (taskTexts !== undefined) flatCarriers.push("task");
		if (aliasTexts !== undefined) flatCarriers.push(read.alias?.name ?? "alias");
		if (flatCarriers.length > 0) {
			return refuseDecision(
				`"append" got both a phased list and flat tasks from ${flatCarriers.join(", ")}; use one shape.`,
				[{ op: "view" }],
			);
		}
		if (listPhases !== undefined) notes.push('**"list" READ AS PHASES FOR append. PASS "items".**');
		else if (itemsPhases !== undefined) notes.push('**READ "items" PHASE RECORDS AS PHASES.**');
		else if (read.alias !== undefined) notes.push(`**"${read.alias.name}" READ AS PHASES ALIAS. PASS "items".**`);
		if (read.phase !== undefined) notes.push('**IGNORED STRAY phase ON append: USED "list". PASS "list" ONLY.**');
		return runDecision({ op: "append", entries: collectNewEntryItems(phased, current) }, notes);
	}
	if (itemsTexts !== undefined && aliasTexts !== undefined) {
		return refuseDecision('"append" received tasks in both "items" and an items alias; use one.', [{ op: "view" }]);
	}
	let flat: readonly string[] | undefined;
	if (itemsTexts !== undefined) flat = itemsTexts;
	else if (aliasTexts !== undefined) {
		flat = aliasTexts;
		notes.push(`**"${read.alias?.name}" READ AS ITEMS ALIAS. PASS "items".**`);
	} else if (taskTexts !== undefined) {
		flat = taskTexts;
		notes.push('**"task" READ AS ITEMS. PASS "items".**');
	}
	if (flat === undefined || flat.length === 0) {
		const onlyPhase = read.phase !== undefined ? ' ("phase" alone adds nothing)' : "";
		return refuseDecision(`append needs at least one task in "items", "list" or "task"; got none${onlyPhase}.`, [
			{ op: "view" },
		]);
	}
	if (taskTexts !== undefined && itemsTexts !== undefined) {
		notes.push('**IGNORED STRAY task ON append: USED "items". PASS "items" ONLY.**');
	}
	const phaseName = read.phase ?? currentPhaseName(current);
	const entries = collectNewEntryItems([{ phase: phaseName, items: uniquePreservingOrder(flat) }], current);
	return runDecision({ op: "append", entries }, notes);
}
