import { envValue } from "../brand.ts";
import type { MemoryReporter } from "../extensions/types.ts";
import type { ResidentStoreSize } from "../session-resident-store-size.ts";

export function memoryReportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envValue("MEMORY_REPORT", env) === "1";
}

/** Heap snapshot formats a report can write: V8's (DevTools-compatible) and JavaScriptCore's GC-debugging one. */
export type MemoryReportSnapshotFormat = "v8" | "jsc";

/**
 * `SENPI_MEMORY_REPORT_SNAPSHOT`: `v8` (or `1`, its meaning before formats existed) writes a V8 snapshot, `jsc` the
 * `bun:jsc` one; unset, `off` or anything else writes none, as before.
 */
export function memoryReportSnapshotFormat(
	env: NodeJS.ProcessEnv = process.env,
): MemoryReportSnapshotFormat | undefined {
	const value = envValue("MEMORY_REPORT_SNAPSHOT", env);
	if (value === "1" || value === "v8") return "v8";
	if (value === "jsc") return "jsc";
	return undefined;
}

/** `SENPI_MEMORY_REPORT_REGIONS=1` adds the `vmmap -summary` region breakdown on darwin; nothing runs without it. */
export function memoryReportRegionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envValue("MEMORY_REPORT_REGIONS", env) === "1";
}

/** Keys the report owns; an extension reporter cannot shadow them. */
export const RESERVED_MEMORY_REPORT_KEYS: ReadonlySet<string> = new Set([
	"sessionId",
	"takenAt",
	"pid",
	"main",
	"kernels",
	"residentStore",
	"runtimeMessages",
	"sessionIndex",
	"tuiRenderCache",
	"tuiTranscript",
	"tuiCaches",
	"regions",
	"heapSnapshot",
	"reporterErrors",
]);

export interface NamedMemoryReporter {
	readonly name: string;
	readonly reporter: MemoryReporter;
}

/** The agent's runtime messages as they sit in memory: resident tokens count as the tokens, not the text they stand for. */
export interface RuntimeMessageFigures {
	readonly count: number;
	readonly utf16Units: number;
	/** JavaScriptCore representation bytes of those strings (`stringRepresentationBytes`). */
	readonly representationBytes: number;
}

/** The session mirror's index: entries it holds and ids its index maps to them. */
export interface SessionIndexFigures {
	readonly fileEntries: number;
	readonly indexedEntries: number;
}

/** What a live session contributes to its report; read only when a report is requested. */
export interface MemoryReportSessionSource {
	sessionId(): string;
	sessionFile(): string | undefined;
	residentStore(): ResidentStoreSize;
	runtimeMessages(): RuntimeMessageFigures;
	sessionIndex(): SessionIndexFigures;
	reporters(): readonly NamedMemoryReporter[];
}

export interface TuiRenderCacheTotals {
	readonly components: number;
	readonly cachedLines: number;
	readonly images: number;
	/** Cards that finished and keep a retained \`result\` (senpi#1960). */
	readonly finishedCards: number;
	/** Byte cost of every live card's cached rendered lines (2 per code unit + 8 per array slot). */
	readonly cachedLinesBytes: number;
	/** Serialized size of the retained \`result\` over every finished card, computed once at finalize. */
	readonly resultBytes: number;
}

/** Figures the interactive transcript reports about itself, by name; only finite numbers reach the report. */
export type TranscriptFigures = Readonly<Record<string, number>>;

interface MemoryReportState {
	readonly sessions: Map<object, MemoryReportSessionSource>;
	tuiRenderCache: (() => TuiRenderCacheTotals) | undefined;
	// Absent on a state another bundle chunk created before this field existed.
	transcriptFigures?: (() => TranscriptFigures) | undefined;
}

// Process-wide, whichever bundle chunk evaluates this module: the RPC handler is loaded lazily and must
// see the sessions the eagerly loaded session runtime registered.
const STATE_KEY = Symbol.for("senpi.memory-report.state");

function state(): MemoryReportState {
	const existing: unknown = Reflect.get(globalThis, STATE_KEY);
	if (isState(existing)) return existing;
	const created: MemoryReportState = { sessions: new Map(), tuiRenderCache: undefined };
	Reflect.set(globalThis, STATE_KEY, created);
	return created;
}

function isState(value: unknown): value is MemoryReportState {
	return typeof value === "object" && value !== null && Reflect.get(value, "sessions") instanceof Map;
}

/** Lists `owner`'s session for reports while the flag is on; the returned function removes it. */
export function registerMemoryReportSession(owner: object, source: MemoryReportSessionSource): () => void {
	if (!memoryReportEnabled()) return () => {};
	const { sessions } = state();
	sessions.set(owner, source);
	return () => {
		if (sessions.get(owner) === source) sessions.delete(owner);
	};
}

export function memoryReportSessionFor(owner: object): MemoryReportSessionSource | undefined {
	return state().sessions.get(owner);
}

export function memoryReportSessions(): MemoryReportSessionSource[] {
	return [...state().sessions.values()];
}

/** Called by the terminal UI: only a process that renders tool cards reports their render cache. */
export function registerTuiRenderCacheSource(read: () => TuiRenderCacheTotals): void {
	state().tuiRenderCache = read;
}

export function tuiRenderCacheTotals(): TuiRenderCacheTotals | undefined {
	return state().tuiRenderCache?.();
}

/**
 * Called by the interactive mode: the report carries the newest provider's figures under `tuiTranscript`. The returned
 * function removes the provider only while it is still the newest, so a replaced transcript cannot unregister the one
 * that replaced it.
 */
export function registerTranscriptFigures(provider: () => TranscriptFigures): () => void {
	const current = state();
	current.transcriptFigures = provider;
	return () => {
		if (current.transcriptFigures === provider) current.transcriptFigures = undefined;
	};
}

/** The newest transcript provider, or `undefined` in a process without an interactive transcript. */
export function transcriptFiguresProvider(): (() => TranscriptFigures) | undefined {
	return state().transcriptFigures;
}
