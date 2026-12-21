import { stripAnsi } from "../../../../utils/ansi.ts";
import type { TodoItem, TodoPhase } from "./todo-types.ts";

/** Similarity floor of the one near-match the resolver accepts (from the labelled near-match study). */
export const NEAR_THRESHOLD = 0.9;
/** Lead over the runner-up required before a near-match is unambiguous. */
export const NEAR_MARGIN = 0.2;
/** Lowest similarity that still earns a suggestion in a refusal. */
export const SUGGESTION_FLOOR = 0.5;

export type TaskMatch =
	| { readonly kind: "exact"; readonly content: string }
	| { readonly kind: "near"; readonly content: string }
	| { readonly kind: "ambiguous-exact"; readonly content: string; readonly phases: readonly string[] }
	| { readonly kind: "ambiguous-near"; readonly candidates: readonly string[] }
	| { readonly kind: "missing"; readonly suggestion?: string };

export type PhaseMatch =
	| { readonly kind: "exact"; readonly name: string }
	| { readonly kind: "near"; readonly name: string }
	| { readonly kind: "ambiguous"; readonly names: readonly string[] }
	| { readonly kind: "ambiguous-near"; readonly names: readonly string[] }
	| { readonly kind: "missing"; readonly suggestion?: string };

export type MatchOptions = { readonly near: boolean; readonly nearOpenOnly?: boolean };

const LEADING_CHECKBOX = /^(?:[-*]\s+)?\[(?:\s|x|X|✓|•|×)\]\s+/;
const TRAILING_STATUS = /\s+\[(?:pending|in_progress|completed|abandoned|cancelled)\](?:\s+\([^()]*\))?$/;
const TRAILING_TAG = /\s+\((?:in progress|dropped)\)$/;

/** The text as written: ANSI colour codes and surrounding whitespace are never part of a task. */
function plainText(text: string): string {
	return stripAnsi(text).trim();
}

/**
 * Removes the tags rendered todo results put around a task (`- [ ] `, `[✓] `, ` (in progress)`,
 * ` [pending] (Phase)`): a model copying a task from a result copies them too.
 */
export function stripDisplayTags(text: string): string {
	return plainText(text).replace(LEADING_CHECKBOX, "").replace(TRAILING_STATUS, "").replace(TRAILING_TAG, "").trim();
}

export function normalizedForMatch(text: string): string {
	return stripDisplayTags(text).replace(/\s+/g, " ").toLowerCase();
}

export function similarity(left: string, right: string): number {
	const a = normalizedForMatch(left);
	const b = normalizedForMatch(right);
	if (!a || !b) return 0;
	if (a === b) return 1;
	if (a.length < 2 || b.length < 2) return 0;
	const pairs = new Map<string, number>();
	for (let index = 0; index < a.length - 1; index += 1) {
		const pair = a.slice(index, index + 2);
		pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
	}
	let overlap = 0;
	for (let index = 0; index < b.length - 1; index += 1) {
		const pair = b.slice(index, index + 2);
		const count = pairs.get(pair) ?? 0;
		if (count > 0) {
			overlap += 1;
			pairs.set(pair, count - 1);
		}
	}
	return (2 * overlap) / (a.length + b.length - 2);
}

type Ranked = { readonly text: string; readonly score: number };

function suggestionScore(candidate: string, query: string): number {
	const a = normalizedForMatch(candidate);
	const b = normalizedForMatch(query);
	if (!a || !b) return 0;
	if (a.includes(b) || b.includes(a)) return 1;
	return similarity(candidate, query);
}

function bestSuggestion(candidates: readonly string[], query: string): string | undefined {
	let best: Ranked | undefined;
	for (const candidate of candidates) {
		const score = suggestionScore(candidate, query);
		if (score >= SUGGESTION_FLOOR && (best === undefined || score > best.score)) best = { text: candidate, score };
	}
	return best?.text;
}

function nearDecision(candidates: readonly string[], query: string): "near" | "ambiguous-near" | "missing" {
	const ranked: Ranked[] = [];
	for (const candidate of candidates) {
		const score = similarity(candidate, query);
		if (score >= NEAR_THRESHOLD) ranked.push({ text: candidate, score });
	}
	ranked.sort((left, right) => right.score - left.score);
	const best = ranked[0];
	if (best === undefined) return "missing";
	const runnerUp = ranked[1];
	const margin = best.score - (runnerUp?.score ?? 0);
	return margin >= NEAR_MARGIN ? "near" : "ambiguous-near";
}

/** Candidates equal to the query once display tags, case and whitespace runs are set aside. */
function normalizedMatches(candidates: readonly string[], query: string): string[] {
	const wanted = normalizedForMatch(query);
	if (wanted === "") return [];
	return candidates.filter((candidate) => normalizedForMatch(candidate) === wanted);
}

function isOpen(item: TodoItem): boolean {
	return item.status === "pending" || item.status === "in_progress";
}

/**
 * Resolves a task text: exact as written (ANSI codes and outer whitespace aside), else (when `near`
 * allows it) the unique candidate equal once display tags, case and whitespace are set aside, else the
 * one strongly similar candidate with a clear margin. `nearOpenOnly` keeps a guess from reopening a
 * completed or abandoned task through `start`.
 */
export function matchTask(phases: readonly TodoPhase[], text: string, options: MatchOptions): TaskMatch {
	const located = phases.flatMap((phase) => phase.tasks.map((task) => ({ task, phaseName: phase.name })));
	const plain = plainText(text);
	const exact = located.filter((entry) => plainText(entry.task.content) === plain);
	if (exact.length === 1) return { kind: "exact", content: exact[0].task.content };
	if (exact.length > 1) {
		return {
			kind: "ambiguous-exact",
			content: exact[0].task.content,
			phases: [...new Set(exact.map((entry) => entry.phaseName))],
		};
	}
	const suggestions = located.map((entry) => entry.task.content);
	if (!options.near) {
		const suggestion = bestSuggestion(suggestions, text);
		return suggestion === undefined ? { kind: "missing" } : { kind: "missing", suggestion };
	}
	const nearPool = located
		.filter((entry) => !options.nearOpenOnly || isOpen(entry.task))
		.map((entry) => entry.task.content);
	const normalized = normalizedMatches(nearPool, text);
	if (normalized.length === 1) return { kind: "near", content: normalized[0] };
	if (normalized.length > 1) return { kind: "ambiguous-near", candidates: normalized };
	const decision = nearDecision(nearPool, text);
	if (decision === "near") {
		const best = nearPool
			.map((candidate) => ({ text: candidate, score: similarity(candidate, text) }))
			.sort((left, right) => right.score - left.score)[0];
		return { kind: "near", content: best.text };
	}
	if (decision === "ambiguous-near") {
		const top = Math.max(...nearPool.map((candidate) => similarity(candidate, text)));
		return {
			kind: "ambiguous-near",
			candidates: nearPool.filter((candidate) => top - similarity(candidate, text) < NEAR_MARGIN),
		};
	}
	const suggestion = bestSuggestion(suggestions, text);
	return suggestion === undefined ? { kind: "missing" } : { kind: "missing", suggestion };
}

/**
 * Resolves a phase name like `matchTask`: exact, else (when `near` allows it) a unique
 * case/whitespace-only difference or the one strongly similar name. `rm` passes `near: false`.
 */
export function matchPhase(phases: readonly TodoPhase[], name: string, options: MatchOptions): PhaseMatch {
	const names = phases.map((phase) => phase.name);
	const plain = plainText(name);
	const exact = phases.filter((phase) => plainText(phase.name) === plain);
	if (exact.length === 1) return { kind: "exact", name: exact[0].name };
	if (exact.length > 1) return { kind: "ambiguous", names: exact.map((phase) => phase.name) };
	if (!options.near) {
		const suggestion = bestSuggestion(names, name);
		return suggestion === undefined ? { kind: "missing" } : { kind: "missing", suggestion };
	}
	const normalized = normalizedMatches(names, name);
	if (normalized.length === 1) return { kind: "near", name: normalized[0] };
	if (normalized.length > 1) return { kind: "ambiguous-near", names: normalized };
	const decision = nearDecision(names, name);
	if (decision === "near") {
		const best = names
			.map((candidate) => ({ name: candidate, score: similarity(candidate, name) }))
			.sort((left, right) => right.score - left.score)[0];
		return { kind: "near", name: best.name };
	}
	if (decision === "ambiguous-near") {
		const top = Math.max(...names.map((candidate) => similarity(candidate, name)));
		return {
			kind: "ambiguous-near",
			names: names.filter((candidate) => top - similarity(candidate, name) < NEAR_MARGIN),
		};
	}
	const suggestion = bestSuggestion(names, name);
	return suggestion === undefined ? { kind: "missing" } : { kind: "missing", suggestion };
}
