import { BoundedCache, nextRenderRevision } from "@earendil-works/pi-tui";
import {
	registerTuiRenderCacheSource,
	type TuiRenderCacheTotals,
} from "../../../core/memory-report/memory-report-registry.ts";
import { HeldRows, lineArrayBytes } from "./held-rows.ts";

// Process-wide totals over every live tool card, kept by O(1) updates; the memory report reads them.
const totals = { components: 0, cachedLines: 0, images: 0, finishedCards: 0, cachedLinesBytes: 0, resultBytes: 0 };
let totalsReported = false;

function readTotals(): TuiRenderCacheTotals {
	return { ...totals };
}

interface CachedLines {
	readonly width: number;
	readonly signature: string;
	readonly lines: readonly string[];
	readonly linesBytes: number;
}

// Every card's rendered lines share one cache charged to the TUI's process budget: the least recently
// rendered cards give up their lines first and render them again when next painted.
const renderedLines = new BoundedCache<number, CachedLines>({
	name: "tool-execution.rendered-lines",
	maxEntries: 1024,
	maxBytes: 16 * 1024 * 1024, // UTF-16 bytes: 2 per code unit of the signature and every line, plus 8 per line slot
	maxEntryBytes: 8 * 1024 * 1024,
	sizeOf: (_card, cached) => cached.signature.length * 2 + cached.linesBytes,
	onEvict: (_card, cached) => {
		totals.cachedLines -= cached.lines.length;
		totals.cachedLinesBytes -= cached.linesBytes;
	},
});
let nextCardKey = 0;

/** One tool card's rendered-lines cache and render revision, counted in the process-wide totals. */
export class ToolExecutionRenderCache {
	readonly #key = nextCardKey++;
	#images = 0;
	#resultBytes = 0;
	#finished = false;
	#disposed = false;
	#revision = nextRenderRevision();
	#holding = false;
	readonly #held = new HeldRows((lines, bytes) => {
		totals.cachedLines += lines;
		totals.cachedLinesBytes += bytes;
	});

	constructor() {
		totals.components++;
		if (totalsReported) return;
		totalsReported = true;
		registerTuiRenderCacheSource(readTotals);
	}

	/** Changes with every invalidation, so a finished card can skip rendering an unchanged frame. */
	get revision(): number {
		return this.#revision;
	}

	/** While on, the card's lines are held outside the shared cache, where other cards cannot push them out. */
	hold(on: boolean): void {
		this.#holding = on;
		if (!on) this.#held.release();
	}

	read(width: number, signature: string): string[] | undefined {
		const held = this.#held.read(width, signature);
		if (held) return [...held];
		const cached = renderedLines.get(this.#key);
		if (!cached || cached.width !== width || cached.signature !== signature) return undefined;
		if (this.#holding && this.#held.hold(width, signature, cached.lines)) renderedLines.delete(this.#key);
		return [...cached.lines];
	}

	/** Replaces the card's lines; lines the budget cannot hold are not cached and render again next frame. */
	store(width: number, signature: string, lines: readonly string[]): void {
		if (this.#holding && this.#held.hold(width, signature, lines)) {
			renderedLines.delete(this.#key);
			return;
		}
		const cached: CachedLines = { width, signature, lines: [...lines], linesBytes: lineArrayBytes(lines) };
		if (!renderedLines.set(this.#key, cached)) return;
		totals.cachedLines += cached.lines.length;
		totals.cachedLinesBytes += cached.linesBytes;
	}

	invalidate(): void {
		renderedLines.delete(this.#key);
		this.#held.release();
		this.#revision = nextRenderRevision();
	}

	/** Image parts the card's current result holds. */
	setImages(count: number): void {
		totals.images += count - this.#images;
		this.#images = count;
	}

	/**
	 * The card finished; \`bytes\` is the serialized size of its retained \`result\`, computed once by the
	 * component at finalize. A streaming card never calls this, so its \`resultBytes\` stays the last
	 * finalized figure - never a partial render's. Calling again replaces the earlier figure.
	 */
	finalizeResult(bytes: number): void {
		if (this.#finished) totals.resultBytes -= this.#resultBytes;
		else {
			this.#finished = true;
			totals.finishedCards++;
		}
		this.#resultBytes = bytes;
		totals.resultBytes += bytes;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		renderedLines.delete(this.#key);
		this.hold(false);
		this.setImages(0);
		if (this.#finished) {
			totals.finishedCards--;
			totals.resultBytes -= this.#resultBytes;
		}
		totals.components--;
	}
}

/** Serialized size of a card's retained result: the JSON of its content parts plus the details payload. */
export function serializedToolResultBytes(result: unknown): number {
	if (typeof result !== "object" || result === null) return 0;
	let bytes = 0;
	try {
		bytes += JSON.stringify(Reflect.get(result, "content") ?? null)?.length ?? 0;
		const details: unknown = Reflect.get(result, "details");
		if (details !== undefined) bytes += JSON.stringify(details)?.length ?? 0;
	} catch {
		// An unserializable payload reports what serialized; accounting never breaks the card.
	}
	return bytes;
}
