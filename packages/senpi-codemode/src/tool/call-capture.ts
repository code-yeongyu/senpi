import { type AgentToolResult, sanitizeTerminalLabel } from "@code-yeongyu/senpi";
import { redactSecrets } from "@earendil-works/pi-ai";
import type { EvalToolCallSummary } from "./types.ts";

export const MAX_ENRICHED_TOOL_CALLS = 30;
export const MAX_AGGREGATED_TOOL_NAMES = 64;
export const MAX_CAPTURED_IDENTIFIER_CODE_POINTS = 128;
const MAX_CAPTURED_TOOL_NAME_CODE_POINTS = 128;
export const MAX_RPC_EVENT_BYTES = 32 * 1024;

const MAX_ARGUMENT_STRING_CODE_POINTS = 512;
const MAX_ARGUMENT_ENTRIES = 32;
const MAX_ARGUMENT_DEPTH = 6;
const MAX_SERIALIZED_ARGUMENT_LENGTH = 4096;
const MAX_RESULT_PREVIEW_CODE_POINTS = 160;
// Redaction sees enough to cover any value the kept text can show, not a whole large output.
const MAX_REDACTED_CHARACTERS = 16_384;
/** The serialized size above which a nested result's details are not kept for its renderer (the eval result persists them). */
const MAX_CAPTURED_DETAILS_CHARACTERS = 16_384;

type BoundedValue = {
	readonly value: unknown;
	readonly truncated: boolean;
};

export interface EvalToolCallMetric {
	readonly name: string;
	readonly startedAt: number;
	ok: boolean | undefined;
	durationMs: number | undefined;
}

export interface CapturedToolCall {
	readonly live: EvalToolCallSummary;
	readonly stored: EvalToolCallSummary;
}

export interface ToolCallCapture {
	readonly callId: string;
	readonly args: ReturnType<typeof boundToolCallArgs>;
	readonly storedArgs: ReturnType<typeof boundToolCallArgs>;
	readonly startedAt: number;
	readonly metric: EvalToolCallMetric;
	readonly includeDetails: boolean;
}

function redactHead(text: string): string {
	return redactSecrets(text.slice(0, MAX_REDACTED_CHARACTERS));
}

export function capCodePoints(text: string, max: number): string {
	let end = 0;
	let count = 0;
	while (count < max && end < text.length) {
		const firstCodeUnit = text.charCodeAt(end);
		const secondCodeUnit = text.charCodeAt(end + 1);
		const isSurrogatePair =
			firstCodeUnit >= 0xd800 && firstCodeUnit <= 0xdbff && secondCodeUnit >= 0xdc00 && secondCodeUnit <= 0xdfff;
		end += isSurrogatePair ? 2 : 1;
		count += 1;
	}
	return end === text.length ? text : `${text.slice(0, end)}…`;
}

function boundValue(value: unknown, depth: number, ancestors: WeakSet<object>, stored: boolean): BoundedValue {
	if (typeof value === "string") {
		const text = stored ? redactHead(value) : value;
		const capped = capCodePoints(text, MAX_ARGUMENT_STRING_CODE_POINTS);
		return { value: capped, truncated: capped !== text || (stored && value.length > MAX_REDACTED_CHARACTERS) };
	}

	if (value === null || typeof value !== "object") return { value, truncated: false };
	if (depth >= MAX_ARGUMENT_DEPTH) return { value: "…", truncated: true };
	if (ancestors.has(value)) throw new Error("cyclic tool-call arguments");

	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			const retainedLength = Math.min(value.length, MAX_ARGUMENT_ENTRIES);
			const clone: unknown[] = [];
			let truncated = value.length > MAX_ARGUMENT_ENTRIES;
			for (let index = 0; index < retainedLength; index += 1) {
				const bounded = boundValue(value[index], depth + 1, ancestors, stored);
				clone.push(bounded.value);
				truncated ||= bounded.truncated;
			}
			return { value: clone, truncated };
		}

		const entries: [string, unknown][] = [];
		let truncated = false;
		let count = 0;
		for (const [key, nestedValue] of Object.entries(value)) {
			if (count >= MAX_ARGUMENT_ENTRIES) {
				truncated = true;
				break;
			}
			const bounded = boundValue(nestedValue, depth + 1, ancestors, stored);
			entries.push([key, bounded.value]);
			truncated ||= bounded.truncated;
			count += 1;
		}
		return { value: Object.fromEntries(entries), truncated };
	} finally {
		ancestors.delete(value);
	}
}

export function boundToolCallArgs(args: unknown, stored = false): { args: unknown; truncated: boolean } {
	try {
		const bounded = boundValue(args, 0, new WeakSet<object>(), stored);
		const serialized = JSON.stringify(bounded.value);
		if (typeof serialized !== "string" || serialized.length > MAX_SERIALIZED_ARGUMENT_LENGTH) {
			return { args: undefined, truncated: true };
		}
		const json = stored ? redactSecrets(serialized) : serialized;
		if (json.length > MAX_SERIALIZED_ARGUMENT_LENGTH) return { args: undefined, truncated: true };
		return { args: json === serialized ? bounded.value : JSON.parse(json), truncated: bounded.truncated };
	} catch {
		return { args: undefined, truncated: true };
	}
}

export function createToolCallMetric(name: string, startedAt: number): EvalToolCallMetric {
	return {
		name: capCodePoints(name, MAX_CAPTURED_TOOL_NAME_CODE_POINTS),
		startedAt,
		ok: undefined,
		durationMs: undefined,
	};
}

function settleToolCallMetric(metric: EvalToolCallMetric, ok: boolean, completedAt: number): void {
	metric.ok = ok;
	metric.durationMs = Math.max(0, completedAt - metric.startedAt);
}

export function recordToolCall(
	toolCalls: CapturedToolCall[],
	ok: boolean,
	capture: ToolCallCapture,
	resultPreview: string | undefined,
	error: string | undefined,
	details?: unknown,
): void {
	const completedAt = Date.now();
	settleToolCallMetric(capture.metric, ok, completedAt);
	const enriched =
		capture.includeDetails &&
		toolCalls.filter((call) => call.live.callId !== undefined).length < MAX_ENRICHED_TOOL_CALLS;
	function summary(stored: boolean): EvalToolCallSummary {
		const { args, truncated } = stored ? capture.storedArgs : capture.args;
		const common = {
			name: capture.metric.name,
			ok,
			...(error === undefined ? {} : { error: capCodePoints(stored ? redactHead(error) : error, 512) }),
			...(capture.includeDetails ? { durationMs: completedAt - capture.startedAt } : {}),
		};
		if (!enriched) return common;
		const preview = stored && resultPreview !== undefined ? redactHead(resultPreview) : resultPreview;
		const kept = stored && details !== undefined ? storedDetails(details) : details;
		return {
			...common,
			callId: capture.callId,
			args,
			...(truncated ? { argsTruncated: true } : {}),
			...(preview === undefined ? {} : { resultPreview: capCodePoints(preview, MAX_RESULT_PREVIEW_CODE_POINTS) }),
			...(kept === undefined ? {} : { details: kept }),
		};
	}
	toolCalls.push({ live: summary(false), stored: summary(true) });
}

function storedDetails(details: unknown): unknown {
	try {
		const json = redactSecrets(
			JSON.stringify(details, (_key, value: unknown) => (typeof value === "string" ? redactSecrets(value) : value)),
		);
		return json.length > MAX_CAPTURED_DETAILS_CHARACTERS ? undefined : JSON.parse(json);
	} catch {
		return undefined;
	}
}

/**
 * A plain JSON copy of a nested result's details for the tool's own renderResult, or undefined when there are none, they
 * are not JSON, or they serialize past MAX_CAPTURED_DETAILS_CHARACTERS: the summary then keeps only its text preview.
 */
export function toolCallResultDetails(result: AgentToolResult<unknown>): unknown {
	if (result.details === undefined) return undefined;
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(result.details);
	} catch {
		return undefined;
	}
	if (serialized === undefined || serialized.length > MAX_CAPTURED_DETAILS_CHARACTERS) return undefined;
	const copy: unknown = JSON.parse(serialized);
	return copy;
}

export function toolCallResultPreview(result: AgentToolResult<unknown>): string | undefined {
	for (const part of result.content) {
		// A preview is a UI line: model-only parts (placeholders, notices, injected context) stay out of it.
		if (part.type !== "text" || part.audience === "model") continue;
		const preview = sanitizeTerminalLabel(part.text).replace(/\s+/gu, " ").trim();
		return preview.length === 0 ? undefined : preview;
	}
	return undefined;
}
