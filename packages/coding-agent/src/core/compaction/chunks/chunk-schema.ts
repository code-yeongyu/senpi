import type { Slots } from "./chunk-core.ts";

export interface ValidationResult {
	readonly slots?: Slots;
	readonly errors: readonly string[];
}
const KEYS = ["goal", "decisions", "facts", "done", "todo", "forbidden"] as const;
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
const strings = (value: unknown, name: string, errors: string[]): string[] => {
	if (!Array.isArray(value)) {
		errors.push(`${name} must be an array`);
		return [];
	}
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.trim() === "" || item.length > 2000) errors.push(`${name} has invalid item`);
		else result.push(item);
	}
	if (result.length > 64) errors.push(`${name} has too many items`);
	return result;
};

export function parseChunkAnswer(
	answer: string,
	sourceText: string,
	seq: number,
	knownTodoIds: readonly string[] = [],
): ValidationResult {
	let text = answer.trim();
	if (text.startsWith("```")) {
		const lines = text.split("\n");
		if (lines.at(-1)?.trim() !== "```") return { errors: ["unclosed code fence"] };
		text = lines.slice(1, -1).join("\n").trim();
	}
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(text) as Record<string, unknown>;
	} catch {
		return { errors: ["invalid JSON"] };
	}
	const errors: string[] = [];
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return { errors: ["answer must be an object"] };
	for (const key of Object.keys(value))
		if (!KEYS.includes(key as (typeof KEYS)[number])) errors.push(`unknown key: ${key}`);
	for (const key of KEYS) if (!(key in value)) errors.push(`missing key: ${key}`);
	const goal = strings(value.goal, "goal", errors);
	const facts = strings(value.facts, "facts", errors);
	const todo: { id: string; text?: string }[] = [];
	if (!Array.isArray(value.todo)) errors.push("todo must be an array");
	else
		for (const [index, item] of value.todo.entries()) {
			const explicitId =
				typeof item === "string"
					? undefined
					: record(item)?.id && typeof record(item)?.id === "string"
						? (record(item)?.id as string)
						: undefined;
			const text =
				typeof item === "string"
					? item
					: record(item)?.text && typeof record(item)?.text === "string"
						? (record(item)?.text as string)
						: undefined;
			if (!text || text.length > 2000) {
				errors.push("todo has invalid item");
				continue;
			}
			todo.push({ id: explicitId ?? `t${seq}.${index + 1}`, text });
		}
	const forbidden = strings(value.forbidden, "forbidden", errors);
	const decisions: { key: string; decision: string; why?: string }[] = [];
	if (!Array.isArray(value.decisions)) errors.push("decisions must be an array");
	else
		for (const item of value.decisions) {
			const itemRecord = record(item);
			if (
				!item ||
				typeof item !== "object" ||
				typeof itemRecord?.key !== "string" ||
				(typeof itemRecord?.decision !== "string" && typeof itemRecord?.value !== "string")
			)
				errors.push("decisions has invalid item");
			else
				decisions.push({
					key: itemRecord?.key as string,
					decision: (itemRecord?.decision as string | undefined) ?? (itemRecord?.value as string),
					...(typeof itemRecord?.why === "string" ? { why: itemRecord.why } : {}),
				});
		}
	const done: { id: string; text?: string }[] = [];
	if (!Array.isArray(value.done)) errors.push("done must be an array");
	else
		for (const [index, item] of value.done.entries()) {
			const explicitId =
				typeof item === "string"
					? item
					: record(item)?.id && typeof record(item)?.id === "string"
						? (record(item)?.id as string)
						: undefined;
			const text =
				record(item)?.text && typeof record(item)?.text === "string" ? (record(item)?.text as string) : undefined;
			const id = explicitId ?? (text === undefined ? undefined : `t${seq}.${index + 1}`);
			if (id === undefined) errors.push("done has invalid item");
			else if (explicitId !== undefined && knownTodoIds.length > 0 && !knownTodoIds.includes(id))
				errors.push(`unknown done id: ${id}`);
			else done.push({ id, ...(text !== undefined ? { text } : {}) });
		}
	for (const fact of facts)
		for (const literal of fact.match(/`([^`]+)`/g) ?? [])
			if (!sourceText.includes(literal.slice(1, -1))) errors.push(`fact lacks provenance: ${literal}`);
	for (const constraint of forbidden) if (!sourceText.includes(constraint)) errors.push("forbidden lacks provenance");
	if (errors.length > 0) return { errors };
	return { slots: { goal, decisions, facts, done, todo, forbidden, opaque: [] }, errors: [] };
}
