import { Type } from "typebox";
import { Value } from "typebox/value";
import { type ProcessFootprint, readOwnFootprint } from "../process-footprint.ts";
import type { ResidentStoreSize } from "../session-resident-store-size.ts";
import { type HostKernelListing, jscHeapSizeOnBun, readCodemodeKernelListings } from "./kernel-registry-read.ts";
import type { FootprintRegionsReading } from "./memory-report-regions.ts";
import {
	type MemoryReportSessionSource,
	type NamedMemoryReporter,
	RESERVED_MEMORY_REPORT_KEYS,
	type RuntimeMessageFigures,
	type SessionIndexFigures,
	type TranscriptFigures,
	type TuiRenderCacheTotals,
	transcriptFiguresProvider,
	tuiRenderCacheTotals,
} from "./memory-report-registry.ts";

export interface MainThreadMemory {
	readonly jscHeapSize?: number;
	readonly heapUsed: number;
	readonly external: number;
	readonly footprint: ProcessFootprint;
	/** `footprint.bytes - jscHeapSize`: what the process holds outside the JavaScript heap (Bun only). */
	readonly nativeEstimate?: number;
}

/** The report keeps the registry's full listing; the shared reader validates the wire shape once. */
type KernelMemoryEntry = HostKernelListing;

/** One shared TUI cache as the renderer publishes it under `senpi.tui.cache-totals`. */
export interface TuiCacheTotals {
	readonly name: string;
	readonly entries: number;
	readonly bytes: number;
	readonly maxBytes: number;
}

/** The renderer's shared cache budget: its total, its ceiling and every cache charged to it. */
export interface TuiCachesReading {
	readonly bytes?: number;
	readonly budgetBytes?: number;
	readonly caches: readonly TuiCacheTotals[];
}

export interface MemoryReportCore {
	readonly sessionId: string;
	readonly takenAt: string;
	readonly pid: number;
	readonly main: MainThreadMemory;
	readonly kernels: readonly KernelMemoryEntry[];
	readonly residentStore: ResidentStoreSize;
	readonly runtimeMessages: RuntimeMessageFigures;
	readonly sessionIndex: SessionIndexFigures;
	readonly tuiRenderCache?: TuiRenderCacheTotals;
	readonly tuiTranscript?: TranscriptFigures;
	readonly tuiCaches?: TuiCachesReading;
	/** Frame-level figure from the TUI (senpi#1960): byte cost of the lines the last frame holds. */
	readonly tui?: { readonly previousLinesBytes: number };
	readonly regions?: FootprintRegionsReading;
	readonly heapSnapshot?: string;
	readonly reporterErrors?: Readonly<Record<string, string>>;
}

/** The core sections plus one section per extension reporter, keyed by the reporter's name. */
export type MemoryReport = MemoryReportCore & Readonly<Record<string, unknown>>;

export interface MemoryReportShared {
	readonly main?: MainThreadMemory;
	readonly heapSnapshot?: string;
	readonly regions?: FootprintRegionsReading;
}

export function buildMemoryReport(source: MemoryReportSessionSource, shared: MemoryReportShared = {}): MemoryReport {
	const { sections, errors } = reporterSections(source.reporters());
	const tuiRenderCache = tuiRenderCacheTotals();
	const tuiTranscript = readTranscriptFigures(errors);
	const tuiCaches = readTuiCaches();
	const frameLineBytes = readFrameLineBytes();
	const core: MemoryReportCore = {
		sessionId: source.sessionId(),
		takenAt: new Date().toISOString(),
		pid: process.pid,
		main: shared.main ?? readMainThreadMemory(),
		kernels: readCodemodeKernelListings(),
		residentStore: source.residentStore(),
		runtimeMessages: source.runtimeMessages(),
		sessionIndex: source.sessionIndex(),
		...(tuiRenderCache === undefined ? {} : { tuiRenderCache }),
		...(tuiTranscript === undefined ? {} : { tuiTranscript }),
		...(tuiCaches === undefined ? {} : { tuiCaches }),
		...(frameLineBytes === undefined ? {} : { tui: { previousLinesBytes: frameLineBytes } }),
		...(shared.regions === undefined ? {} : { regions: shared.regions }),
		...(shared.heapSnapshot === undefined ? {} : { heapSnapshot: shared.heapSnapshot }),
		...(Object.keys(errors).length === 0 ? {} : { reporterErrors: errors }),
	};
	return { ...sections, ...core };
}

export function readMainThreadMemory(): MainThreadMemory {
	const usage = process.memoryUsage();
	const jscHeapSize = jscHeapSizeOnBun();
	const footprint = readOwnFootprint();
	return {
		...(jscHeapSize === undefined ? {} : { jscHeapSize }),
		heapUsed: usage.heapUsed,
		external: usage.external,
		footprint,
		...(jscHeapSize === undefined ? {} : { nativeEstimate: footprint.bytes - jscHeapSize }),
	};
}

function readTranscriptFigures(errors: Record<string, string>): TranscriptFigures | undefined {
	const provider = transcriptFiguresProvider();
	if (provider === undefined) return undefined;
	try {
		return finiteFigures(provider());
	} catch (error) {
		errors.tuiTranscript = error instanceof Error ? error.message : String(error);
		return undefined;
	}
}

// The TUI publishes its frame-line byte total under this process-global key (tui.ts); read structurally
// so the report never imports the renderer into a host that runs headless.
const FRAME_LINE_BYTES_KEY = Symbol.for("senpi.tui.frame-line-bytes");

/** The TUI's frame-line byte total, or \`undefined\` in a process that has not rendered a frame yet. */
function readFrameLineBytes(): number | undefined {
	const state: unknown = Reflect.get(globalThis, FRAME_LINE_BYTES_KEY);
	if (typeof state !== "object" || state === null) return undefined;
	const bytes: unknown = Reflect.get(state, "bytes");
	return typeof bytes === "number" && Number.isFinite(bytes) ? bytes : undefined;
}

// The renderer publishes its shared cache ledger under this process-global key, `{ bytes, budgetBytes, caches }`
// (a bare `caches` array is read too); read structurally for the same reason as the frame figure.
const TUI_CACHE_TOTALS_KEY = Symbol.for("senpi.tui.cache-totals");

const tuiCacheTotalsSchema = Type.Object({
	name: Type.String(),
	entries: Type.Number(),
	bytes: Type.Number(),
	maxBytes: Type.Number(),
});

function readTuiCaches(): TuiCachesReading | undefined {
	const published: unknown = Reflect.get(globalThis, TUI_CACHE_TOTALS_KEY);
	const ledger: unknown = Array.isArray(published) ? { caches: published } : published;
	if (typeof ledger !== "object" || ledger === null) return undefined;
	const caches: unknown = Reflect.get(ledger, "caches");
	if (!Array.isArray(caches)) return undefined;
	const totals = finiteFigures({
		bytes: Reflect.get(ledger, "bytes"),
		budgetBytes: Reflect.get(ledger, "budgetBytes"),
	});
	return {
		...totals,
		caches: caches
			.filter((entry) => Value.Check(tuiCacheTotalsSchema, entry))
			.map(({ name, entries, bytes, maxBytes }: TuiCacheTotals) => ({ name, entries, bytes, maxBytes })),
	};
}

function reporterSections(reporters: readonly NamedMemoryReporter[]): {
	sections: Record<string, Record<string, number>>;
	errors: Record<string, string>;
} {
	const sections: Record<string, Record<string, number>> = {};
	const errors: Record<string, string> = {};
	for (const { name, reporter } of reporters) {
		if (RESERVED_MEMORY_REPORT_KEYS.has(name) || name in sections || name in errors) continue;
		try {
			sections[name] = finiteFigures(reporter());
		} catch (error) {
			errors[name] = error instanceof Error ? error.message : String(error);
		}
	}
	return { sections, errors };
}

function finiteFigures(figures: unknown): Record<string, number> {
	if (typeof figures !== "object" || figures === null) return {};
	const kept: Record<string, number> = {};
	for (const [key, value] of Object.entries(figures)) {
		if (typeof value === "number" && Number.isFinite(value)) kept[key] = value;
	}
	return kept;
}
