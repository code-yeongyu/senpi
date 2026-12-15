import {
	type Component,
	Container,
	claimFrameRow,
	copyLineSources,
	currentRenderRevision,
	dispatchMouseEvent,
	frameMode,
	frameScrollbackRows,
	getCapabilities,
	joinLineArrays,
	MAX_HISTORY_LINES,
	mainScreenHistoryLines,
	publishStableRows,
	renderAtFrameRow,
	Spacer,
	type TerminalCapabilities,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { DormantTranscriptRun, reservedRows, zonePrefixesOf } from "./transcript-run.ts";

/**
 * Tunables for progressive transcript hydration.
 *
 * `tailBudget` is the number of trailing children painted on the first frame:
 * enough to fill the visible viewport, never the whole persisted history.
 * `warmChunkSize` bounds how many earlier children are rendered per macrotask
 * so hydration never blocks input handling.
 */
export type ProgressiveTranscriptOptions = {
	readonly tailBudget: number;
	readonly warmChunkSize: number;
	readonly requestRender: () => void;
	/** Line shown above the kept history on the main screen; `hidden` counts the earlier messages left out. */
	readonly historyMarker?: (hidden: number) => string;
	/**
	 * The fullscreen scroll view over the document this transcript ends, read once per fullscreen frame; `undefined`
	 * outside fullscreen. With it, children far from the viewport drop their rendered output and paint blank rows of the
	 * same height, which no frame shows: the frame that scrolls near them renders them again first.
	 */
	readonly viewport?: () => TranscriptViewport | undefined;
};

/** A fullscreen scroll view over the document this transcript ends, in rows of that document. */
export type TranscriptViewport = {
	/** First visible row as the scroll view holds it before this frame's layout. */
	readonly scrollTop: number;
	readonly height: number;
	/** The view sticks to the document's end, so this frame shows its last rows whatever `scrollTop` says. */
	readonly followingEnd: boolean;
	/** Rows the screen reads beyond the viewport (a selection), or every row while a search scans the document. */
	readonly keep?: "all" | { readonly top: number; readonly bottom: number };
};

/** A display child above the main-screen window, offered to the host to make dormant. */
export type ReleasedTranscriptChild = {
	/** Index among the display children when it was released. */
	readonly index: number;
	readonly child: Component;
};

/** Owner of the transcript's dormant runs: the exploration container, backed by the interactive mode's materializer. */
export interface TranscriptRetention {
	/** Children above the main-screen window; the host may replace whole rebuildable segments among them with dormant runs. */
	release(children: readonly ReleasedTranscriptChild[]): void;
	/** Hydration reached a dormant run: the host rebuilds it from the session, splices it in and calls `restored()`. */
	restore(run: DormantTranscriptRun): void;
}

/** The main-screen marker above kept history, unstyled. */
export function defaultHistoryMarker(hidden: number): string {
	return `${hidden.toLocaleString("en-US")} earlier ${hidden === 1 ? "message" : "messages"} · /tree to browse, or switch to fullscreen`;
}

/** A kept window may grow to this multiple of its budget before its top moves; each move replays it once. */
const HISTORY_SLACK = 1.5;

/** Lines a main-screen frame of `rows` rows measures from the end of the transcript before its kept window settles. */
function keptHistoryLineTarget(rows: number): number {
	// Fullscreen keeps the automatic cache size even when an explicit history size is larger.
	return Math.ceil(Math.min(MAX_HISTORY_LINES, mainScreenHistoryLines(rows)) * HISTORY_SLACK) + 1;
}

/** Fullscreen keeps the children within this many viewport heights of the viewport materialized. */
const RETENTION_SCREENS = 3;

/** Trailing children painted on the first frame; roughly two tall viewports of messages. */
export const DEFAULT_TAIL_BUDGET = 60 as const;

/** Earlier children warmed per macrotask during background hydration. */
export const DEFAULT_WARM_CHUNK_SIZE = 100 as const;

/** Watermark sentinel: no frame has been painted yet, so nothing is proven renderable. */
const PENDING_FIRST_PAINT = -1 as const;

/** What a cached child render was produced under; any difference makes it stale. */
type RenderKey = {
	readonly width: number;
	readonly capabilities: TerminalCapabilities;
	readonly generation: number;
};

type CachedChildRender = RenderKey & { readonly revision: number; readonly lines: readonly string[] };

/** Display child index ranges `[first, last)` a fullscreen frame keeps real; every other revisioned child is reserved. */
type RetainedRanges = readonly (readonly [first: number, last: number])[];

/**
 * The leading run of revisioned children painted last frame. While every one of them is the same
 * object at the same revision, their joined lines are reused as-is and none of them is rendered.
 */
type StablePrefix = RenderKey & {
	readonly from: number;
	/** Render revision clock when the prefix was checked; unchanged means no revisioned child changed. */
	readonly clock: number;
	/** The fullscreen ranges kept real when it was painted: reserved rows differ from real ones. */
	readonly retained: RetainedRanges | undefined;
	readonly children: readonly Component[];
	readonly revisions: readonly number[];
	readonly heights: readonly number[];
	readonly lines: readonly string[];
};

type PaintedLayout = { readonly width: number; readonly children: readonly Component[]; readonly heights: number[] };

function sameKey(left: RenderKey, right: RenderKey): boolean {
	return (
		left.width === right.width && left.capabilities === right.capabilities && left.generation === right.generation
	);
}

function isRetained(ranges: RetainedRanges | undefined, index: number): boolean {
	if (ranges === undefined) return true;
	for (const [first, last] of ranges) if (index >= first && index < last) return true;
	return false;
}

function sameRanges(left: RetainedRanges | undefined, right: RetainedRanges | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	return (
		left.length === right.length &&
		left.every(([first, last], index) => first === right[index]?.[0] && last === right[index]?.[1])
	);
}

/**
 * A transcript container that paints a bounded, fully-styled tail on its first
 * frame and warms the earlier history in bounded `setImmediate` chunks.
 *
 * Resuming a long session used to Markdown-render every persisted message
 * before the first paint, so `/resume` blocked for hundreds of milliseconds on
 * work the user could not see. Children are still the real message and tool
 * components and are still rendered by their own `render(width)`, so the
 * visible tail is pixel-identical to the eager path; only the render *order*
 * changes. Once hydration completes the container behaves exactly like its
 * `Container` base, which keeps scrolling, history, and full-transcript output
 * unchanged.
 *
 * With a retention host (the interactive mode's transcript), the children above the main-screen window are offered to
 * it, and whole rebuildable segments among them become dormant runs that keep only what rebuilds them from the session.
 * A dormant run is never measured, warmed or painted: it only exists above the main-screen window and above the
 * published watermark, and hydration (the one path that publishes earlier children) has the host rebuild every dormant
 * run in a chunk before it warms and publishes that chunk. Fullscreen never makes a child dormant; children far from
 * its viewport only drop their rendered output, which they render again synchronously from their own data.
 */
export class ProgressiveTranscriptContainer extends Container {
	private readonly tailBudget: number;
	private readonly warmChunkSize: number;
	private readonly requestRender: () => void;
	private readonly viewport: (() => TranscriptViewport | undefined) | undefined;
	private retention: TranscriptRetention | undefined;

	/**
	 * Index of the first child published to the TUI. It stays at the first
	 * frame's tail boundary until the deferred head is fully warmed, then drops
	 * to zero in one atomic completion repaint.
	 */
	private visibleFrom: number = PENDING_FIRST_PAINT;
	/** Index of the first child whose render cache is warmed. */
	private warmedFrom: number = PENDING_FIRST_PAINT;
	private hydrationScheduled = false;
	private hydrationGeneration = 0;
	/**
	 * Deliberately NOT named `disposed`: `Container` keeps a private `disposed`
	 * own-property guard, and a same-named subclass field lands in the same slot,
	 * so setting it before `super.dispose()` would make the base early-return and
	 * silently skip disposing every child.
	 */
	private hydrationHalted = false;

	/** Width of the last painted frame, reused to warm the head at the real render width. */
	private lastRenderWidth: number | undefined;

	private readonly childRenders = new WeakMap<Component, CachedChildRender>();
	/** Last painted output and frame row of each live child, for rows already in native scrollback. */
	private readonly scrolledLiveRows = new WeakMap<
		Component,
		RenderKey & { readonly row: number; readonly lines: readonly string[] }
	>();
	/** Bumped by `invalidate()` (theme change): every cached render from before is stale. */
	private generation = 0;
	private stablePrefix: StablePrefix | undefined;
	private paintedLayout: PaintedLayout | undefined;
	private readonly historyMarker: (hidden: number) => string;
	/**
	 * First child kept on the main screen. Earlier children stay mounted (and in the session file,
	 * `/tree` and fullscreen) but are not written to the terminal, so resume and full repaints cost
	 * O(kept history) instead of O(session). Moves forward only in steps, see `HISTORY_SLACK`.
	 */
	private historyStart = 0;
	/** Non-spacer children before `start`; `anchor` is the child just before `start` when counted. */
	private hiddenMessages:
		| { readonly start: number; readonly anchor: Component | undefined; readonly count: number }
		| undefined;
	/** Children below this index are not warmed: the main screen will never paint them. */
	private hydrationFloor = 0;
	private readonly childHeights = new WeakMap<
		Component,
		RenderKey & { readonly height: number; readonly revision: number | undefined }
	>();
	/** Children below this index were already offered to the retention host after leaving the main-screen window. */
	private releasedBelow = 0;
	/** Children whose output was released far from the fullscreen viewport: they paint reserved rows with these zones. */
	private readonly releasedOutput = new WeakMap<
		Component,
		RenderKey & { readonly zones: readonly (readonly [number, string])[] }
	>();
	/** What the last fullscreen frame kept real, for the warm chunks that measure the head after it. */
	private lastRetained: RetainedRanges | undefined;

	constructor(options: ProgressiveTranscriptOptions) {
		super();
		this.tailBudget = options.tailBudget;
		this.warmChunkSize = options.warmChunkSize;
		this.requestRender = options.requestRender;
		this.historyMarker = options.historyMarker ?? defaultHistoryMarker;
		this.viewport = options.viewport;
	}

	/** Installs (or removes) the owner of dormant runs; without one nothing is ever released to it. */
	setRetention(retention: TranscriptRetention | undefined): void {
		this.retention = retention;
	}

	/** True when every child has been rendered at least once and no work is pending. */
	get isFullyHydrated(): boolean {
		return (
			this.warmedFrom !== PENDING_FIRST_PAINT && this.warmedFrom <= this.hydrationFloor && !this.hydrationScheduled
		);
	}

	override render(width: number): string[] {
		this.lastRenderWidth = width;
		const frameRow = claimFrameRow(this);
		const total = this.children.length;
		// Children replaced by fewer in place (without clear/detachAll) must not leave the watermarks past the end.
		if (this.visibleFrom > total) this.visibleFrom = total;
		if (this.warmedFrom > total) this.warmedFrom = total;
		const key: RenderKey = { width, capabilities: getCapabilities(), generation: this.generation };
		const regular = frameMode() === "regular";
		// A fullscreen frame measures the main-screen window from the start again: the next one offers its whole head.
		if (regular) this.lastRetained = undefined;
		else this.releasedBelow = 0;
		const floor = regular ? this.keptHistoryStart(key) : 0;
		if (floor === 0) this.historyStart = 0;
		this.hydrationFloor = floor;
		// Fullscreen renders the transcript inside a scroll view that publishes its content rows (claimFrameRow).
		const view = regular || frameRow === undefined ? undefined : this.viewport?.();
		const lines = this.paintFrame(width, frameRow, total, floor, key, view);
		if (regular) this.releaseAboveWindow(floor);
		else if (view !== undefined) this.releaseFarOutput(key);
		return lines;
	}

	private paintFrame(
		width: number,
		frameRow: number | undefined,
		total: number,
		floor: number,
		key: RenderKey,
		view: TranscriptViewport | undefined,
	): string[] {
		if (this.visibleFrom !== PENDING_FIRST_PAINT && this.visibleFrom > floor && total > 0) {
			// The window widened (e.g. switching to fullscreen): warm the newly needed head in the background like a resume,
			// and keep painting the already-shown range until it is ready.
			this.scheduleHydration();
			return this.paint(this.visibleFrom, total, width, frameRow, key, view);
		}
		if ((this.visibleFrom !== PENDING_FIRST_PAINT && this.visibleFrom <= floor) || total === 0) {
			this.visibleFrom = floor;
			this.warmedFrom = Math.min(Math.max(this.warmedFrom, 0), floor);
			return this.paint(floor, total, width, frameRow, key, view);
		}

		const firstVisible = Math.max(floor, total - this.tailBudget);
		if (firstVisible === floor) {
			// Everything that will be shown fits the visible budget: nothing is worth deferring.
			this.visibleFrom = floor;
			this.warmedFrom = floor;
			return this.paint(floor, total, width, frameRow, key, view);
		}

		if (this.visibleFrom === PENDING_FIRST_PAINT) {
			this.visibleFrom = firstVisible;
			this.warmedFrom = firstVisible;
		}
		this.scheduleHydration();
		return this.paint(this.visibleFrom, total, width, frameRow, key, view);
	}

	/** Children `[from, total)`, preceded by the marker line when earlier history is left out. */
	private paint(
		from: number,
		total: number,
		width: number,
		frameRow: number | undefined,
		key: RenderKey,
		view: TranscriptViewport | undefined,
	): string[] {
		if (from === 0 || from !== this.historyStart || this.historyStart === 0) {
			const retained =
				view === undefined || frameRow === undefined
					? undefined
					: this.fullscreenRetained(from, total, key, frameRow, view);
			this.lastRetained = retained;
			return this.renderRange(from, total, width, true, frameRow, retained);
		}
		const marker = this.historyMarker(this.hiddenMessageCount(from));
		return this.renderRange(
			from,
			total,
			width,
			true,
			frameRow === undefined ? undefined : frameRow + 1,
			undefined,
			marker,
		);
	}

	/**
	 * Appends below the window never change the hidden count, and a window move only adds the
	 * children it passed, so this stays O(moved children) unless earlier children were replaced.
	 */
	private hiddenMessageCount(start: number): number {
		const cached = this.hiddenMessages;
		const intact = cached !== undefined && cached.start <= start && this.children[cached.start - 1] === cached.anchor;
		let count = intact ? cached.count : 0;
		for (let index = intact ? cached.start : 0; index < start; index++) {
			const child = this.children[index];
			if (child instanceof DormantTranscriptRun) count += child.messageCount;
			else if (!(child instanceof Spacer)) count++;
		}
		this.hiddenMessages = { start, anchor: this.children[start - 1], count };
		return count;
	}

	/**
	 * Index of the first child kept on the main screen. The kept window holds at least the history
	 * budget of lines and may grow to `HISTORY_SLACK` times it before its top jumps forward, so
	 * ordinary appends never change rows above the screen.
	 */
	private keptHistoryStart(key: RenderKey): number {
		const total = this.children.length;
		const budget = mainScreenHistoryLines();
		let start = Math.min(this.historyStart, total);
		let lines = 0;
		let index = total;
		while (index > start && lines <= budget * HISTORY_SLACK) {
			const child = this.children[index - 1]!;
			// A dormant run is never measured: the window keeps its top until hydration has rebuilt it (`warmNextChunk`).
			if (child instanceof DormantTranscriptRun) break;
			index--;
			lines += this.heightOf(child, key);
		}
		if (lines > budget * HISTORY_SLACK) {
			lines = 0;
			index = total;
			while (index > 0 && lines < budget) {
				index--;
				lines += this.heightOf(this.children[index]!, key);
			}
			start = index;
		}
		if (start > this.historyStart) this.releaseRenders(this.historyStart, start);
		this.historyStart = start;
		return start;
	}

	/**
	 * Children that moved above the kept window are never painted on the main screen again; their
	 * cached lines (here and inside the component) would otherwise grow with every message of a long
	 * run. Fullscreen and a width or theme change render them again on demand.
	 */
	private releaseRenders(from: number, to: number): void {
		for (let index = from; index < to; index++) {
			const child = this.children[index];
			if (child === undefined) continue;
			this.childRenders.delete(child);
			this.childHeights.delete(child);
			this.scrolledLiveRows.delete(child);
			child.invalidate();
		}
		// Released rows are cold again: fullscreen warms them in the background before showing them.
		if (this.warmedFrom !== PENDING_FIRST_PAINT && this.warmedFrom < to) this.warmedFrom = to;
		this.stablePrefix = undefined;
	}

	/**
	 * Offers the children above the main-screen window to the retention host once, so the rebuildable segments among
	 * them become dormant runs. The main screen never paints them again: its window's top only moves forward, and only a
	 * fullscreen frame (or a cleared transcript) measures the window from the start again.
	 */
	private releaseAboveWindow(floor: number): void {
		if (this.releasedBelow > floor) this.releasedBelow = floor;
		if (this.retention === undefined || floor <= this.releasedBelow) return;
		const released: ReleasedTranscriptChild[] = [];
		for (let index = this.releasedBelow; index < floor; index++) {
			const child = this.children[index];
			if (child === undefined || child instanceof DormantTranscriptRun) continue;
			released.push({ index, child });
		}
		this.releasedBelow = floor;
		if (released.length > 0) this.retention.release(released);
	}

	/** The host rebuilt released history to show it whole: the next main-screen frame offers its whole head again. */
	offerHeadAgain(): void {
		this.releasedBelow = 0;
	}

	/** After a fullscreen frame: the children outside what it kept real drop their rendered output (`releaseOutput`). */
	private releaseFarOutput(key: RenderKey): void {
		const retained = this.lastRetained;
		if (retained === undefined) return;
		for (let index = 0; index < this.children.length; index++) {
			const child = this.children[index];
			if (child !== undefined && !isRetained(retained, index)) this.releaseOutput(child, key);
		}
	}

	/**
	 * Drops a far child's rendered output, here and inside the component (built content, highlighted code), but keeps its
	 * height (re-recorded under its new revision, since invalidating changes no state it renders from) and its rows'
	 * OSC 133 zones. Its data stays, so the frame that keeps it real again renders the same lines synchronously.
	 * Nothing happens when it already released under this key or renders every frame (a live child).
	 */
	private releaseOutput(child: Component, key: RenderKey): void {
		const done = this.releasedOutput.get(child);
		if (done !== undefined && sameKey(done, key)) return;
		const revision = child.getRenderRevision?.();
		const height = this.childHeights.get(child);
		if (revision === undefined || height === undefined || !sameKey(height, key)) return;
		const zones = zonePrefixesOf(this.childRenders.get(child)?.lines ?? []);
		this.childRenders.delete(child);
		this.scrolledLiveRows.delete(child);
		child.invalidate();
		this.childHeights.set(child, { ...key, height: height.height, revision: child.getRenderRevision?.() });
		this.releasedOutput.set(child, { ...key, zones });
		this.stablePrefix = undefined;
	}

	/**
	 * Display children a fullscreen frame keeps real: those within `RETENTION_SCREENS` viewport heights of the rows the
	 * scroll view will show, the rows the screen reads beyond it, and the main screen's kept window at the end (leaving
	 * fullscreen paints it from the same cached lines as before). `undefined` keeps every child real.
	 *
	 * The transcript ends the scroll view's document, so the document's height is its own row plus its height, and the
	 * rows the view will show follow the scroll view's own clamping (`ScrollView.updateLayout`).
	 */
	private fullscreenRetained(
		from: number,
		total: number,
		key: RenderKey,
		frameRow: number,
		view: TranscriptViewport,
	): RetainedRanges | undefined {
		if (view.keep === "all" || view.height <= 0) return undefined;
		const tops = new Array<number>(total - from + 1);
		let rows = 0;
		for (let index = from; index < total; index++) {
			tops[index - from] = rows;
			const child = this.children[index];
			if (child !== undefined) rows += this.heightOf(child, key);
		}
		tops[total - from] = rows;
		const maxTop = Math.max(0, frameRow + rows - view.height);
		const top = view.followingEnd ? maxTop : Math.min(Math.max(0, view.scrollTop), maxTop);
		const margin = RETENTION_SCREENS * view.height;
		const rowRanges: [number, number][] = [
			[top - margin - frameRow, top + view.height + margin - frameRow],
			[rows - keptHistoryLineTarget(view.height), rows],
		];
		if (view.keep !== undefined) rowRanges.push([view.keep.top - frameRow, view.keep.bottom - frameRow]);
		// First child whose rows end after `row`: tops are ascending, so a binary search finds it.
		const childAt = (row: number): number => {
			let low = 0;
			let high = total - from;
			while (low < high) {
				const middle = (low + high) >> 1;
				if ((tops[middle + 1] ?? rows) <= row) low = middle + 1;
				else high = middle;
			}
			return from + low;
		};
		return rowRanges
			.filter(([first, last]) => last > first)
			.map(([first, last]) => [childAt(Math.max(0, first)), childAt(Math.max(0, last - 1)) + 1] as const);
	}

	private heightOf(child: Component, key: RenderKey): number {
		const known = this.childHeights.get(child);
		if (
			known !== undefined &&
			known.width === key.width &&
			known.capabilities === key.capabilities &&
			known.generation === key.generation &&
			(known.revision === undefined || known.revision === child.getRenderRevision?.())
		) {
			return known.height;
		}
		const { lines, revision } = this.renderChild(child, key, undefined, 0);
		if (revision !== undefined) this.childHeights.set(child, { ...key, height: lines.length, revision });
		return lines.length;
	}

	/**
	 * The host replaced display children `[at, at + removed)` with `added` others (a segment made dormant, or a rebuilt
	 * segment in place of its run): index-based state after them moves with them.
	 */
	noteSplice(at: number, removed: number, added: number): void {
		this.stablePrefix = undefined;
		const delta = added - removed;
		if (delta === 0) return;
		const move = (index: number): number => {
			if (index >= at + removed) return index + delta;
			return index > at ? at + added : index;
		};
		if (this.visibleFrom !== PENDING_FIRST_PAINT) this.visibleFrom = move(this.visibleFrom);
		if (this.warmedFrom !== PENDING_FIRST_PAINT) this.warmedFrom = move(this.warmedFrom);
		this.historyStart = move(this.historyStart);
		this.hydrationFloor = move(this.hydrationFloor);
		this.releasedBelow = move(this.releasedBelow);
		const hidden = this.hiddenMessages;
		if (hidden !== undefined) this.hiddenMessages = { ...hidden, start: move(hidden.start) };
		this.lastRetained = this.lastRetained?.map(([first, last]) => [move(first), move(last)] as const);
	}

	/** The host spliced a rebuilt run in: keep warming the head if that waited for it, and paint it. */
	restored(): void {
		this.stablePrefix = undefined;
		if (this.warmedFrom !== PENDING_FIRST_PAINT && this.warmedFrom > this.hydrationFloor) this.scheduleHydration();
		this.requestRender();
	}

	/** Rendered lines this container holds for its children, for the memory report. */
	retainedLines(): number {
		let lines = 0;
		for (const child of this.children) {
			lines += this.childRenders.get(child)?.lines.length ?? 0;
			lines += this.scrolledLiveRows.get(child)?.lines.length ?? 0;
		}
		return lines;
	}

	/** Drop every cached child render, e.g. after a theme change reached children outside this container. */
	invalidateCache(): void {
		this.generation += 1;
		this.stablePrefix = undefined;
		this.paintedLayout = undefined;
	}

	override invalidate(): void {
		this.invalidateCache();
		super.invalidate();
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const layout = this.paintedLayout;
		// A click laid out for another width than the last paint cannot be mapped to what is on screen.
		if (layout?.width !== event.width) return undefined;
		if (event.y < 0 || event.y >= event.height) return undefined;
		let childY = 0;
		for (let index = 0; index < layout.children.length; index++) {
			const child = layout.children[index]!;
			const height = layout.heights[index] ?? 0;
			if (event.y >= childY && event.y < childY + height) {
				return dispatchMouseEvent(child, { ...event, y: event.y - childY, height });
			}
			childY += height;
		}
		return undefined;
	}

	// `addChild` is inherited: a live message appended before hydration finishes
	// sits past the watermark, so it paints on the very next frame.

	override clear(): void {
		this.cancelHydration();
		this.rearmHydration();
		this.resetWindowState();
		super.clear();
	}

	override detachAll(): void {
		this.cancelHydration();
		this.rearmHydration();
		this.resetWindowState();
		super.detachAll();
	}

	private resetWindowState(): void {
		this.stablePrefix = undefined;
		this.paintedLayout = undefined;
		this.historyStart = 0;
		this.hiddenMessages = undefined;
		this.releasedBelow = 0;
		this.lastRetained = undefined;
	}

	/**
	 * Reuse re-arms hydration. `clear()` and `detachAll()` declare that this
	 * container is being repopulated with new content, so the watermark AND the
	 * teardown halt both have to return to their pre-first-paint state. Resetting
	 * only the watermark left a disposed-then-reused container silently inert: it
	 * painted its bounded tail forever and never warmed the deferred head, because
	 * `scheduleHydration()` and `warmNextChunk()` both early-return on the halt.
	 *
	 * Deliberately not folded into `cancelHydration()`: `dispose()` calls that
	 * immediately after setting the halt, so re-arming there would undo teardown.
	 */
	private rearmHydration(): void {
		this.visibleFrom = PENDING_FIRST_PAINT;
		this.warmedFrom = PENDING_FIRST_PAINT;
		this.hydrationHalted = false;
	}

	override dispose(): void {
		this.hydrationHalted = true;
		this.cancelHydration();
		super.dispose();
	}

	// `invalidate` is inherited: `Container.invalidate` already walks every child,
	// so a theme switch reaches the un-warmed head and it cannot warm with a stale palette.

	/**
	 * Render children `[from, to)`. A child that reports a render revision is rendered once per
	 * (width, capabilities, theme generation, revision) and its lines are reused afterwards; the
	 * leading run of such children is reused as one joined block while it is unchanged. Children
	 * without a revision (streaming, animating, unknown) render every frame exactly as before.
	 * Outside `retained` (fullscreen, far from the viewport) a revisioned child paints reserved rows instead. A painted
	 * range starts with `marker` as its own line when one is given.
	 */
	private renderRange(
		from: number,
		to: number,
		width: number,
		painted = false,
		frameRow: number | undefined = undefined,
		retained: RetainedRanges | undefined = undefined,
		marker: string | undefined = undefined,
	): string[] {
		const key: RenderKey = { width, capabilities: getCapabilities(), generation: this.generation };
		// Only the main screen has rows in native scrollback; elsewhere a frame row only locates the transcript.
		const trackScrollback = frameRow !== undefined && frameMode() === "regular";
		const scrollbackRows = trackScrollback ? frameScrollbackRows() : 0;
		const reused = painted ? this.reusablePrefix(from, to, key, retained) : undefined;
		const prefixChildren: Component[] = reused ? [...reused.children] : [];
		const prefixRevisions: number[] = reused ? [...reused.revisions] : [];
		const prefixHeights: number[] = reused ? [...reused.heights] : [];
		const prefixChunks: (readonly string[])[] = reused ? [reused.lines] : [];
		const tailChunks: (readonly string[])[] = [];
		const tailChildren: Component[] = [];
		const tailHeights: number[] = [];
		let prefixOpen = true;
		let row = frameRow === undefined ? undefined : frameRow + (reused?.lines.length ?? 0);
		for (let index = from + prefixChildren.length; index < to; index++) {
			const child = this.children[index];
			if (child === undefined) continue;
			const { lines, revision } = isRetained(retained, index)
				? this.renderChild(child, key, trackScrollback ? row : undefined, scrollbackRows, row)
				: this.reservedChild(child, key, row, scrollbackRows, trackScrollback);
			this.childHeights.set(child, { ...key, height: lines.length, revision });
			if (row !== undefined) row += lines.length;
			if (prefixOpen && revision !== undefined) {
				prefixChildren.push(child);
				prefixRevisions.push(revision);
				prefixHeights.push(lines.length);
				prefixChunks.push(lines);
				continue;
			}
			prefixOpen = false;
			tailChildren.push(child);
			tailHeights.push(lines.length);
			tailChunks.push(lines);
		}
		if (!painted) return joinLineArrays([...prefixChunks, ...tailChunks]);

		// Always an array this container made, which it never changes, so it can be published as unchanged rows.
		const prefixLines =
			reused !== undefined && prefixChunks.length === 1 ? reused.lines : joinLineArrays(prefixChunks);
		this.stablePrefix = {
			...key,
			clock: currentRenderRevision(),
			from,
			retained,
			children: prefixChildren,
			revisions: prefixRevisions,
			heights: prefixHeights,
			lines: prefixLines,
		};
		if (marker === undefined) {
			this.paintedLayout = {
				width,
				children: [...prefixChildren, ...tailChildren],
				heights: [...prefixHeights, ...tailHeights],
			};
			const output = joinLineArrays([prefixLines, ...tailChunks]);
			publishStableRows(output, prefixLines, 0);
			return output;
		}
		this.paintedLayout = {
			width,
			children: [HISTORY_MARKER_SLOT, ...prefixChildren, ...tailChildren],
			heights: [1, ...prefixHeights, ...tailHeights],
		};
		const output = joinLineArrays([[marker], prefixLines, ...tailChunks]);
		publishStableRows(output, prefixLines, 1);
		return output;
	}

	/**
	 * A child outside what the fullscreen frame keeps real paints its height in blank rows (with its rows' OSC 133 zones),
	 * which no frame shows; a child that renders every frame stays real.
	 */
	private reservedChild(
		child: Component,
		key: RenderKey,
		row: number | undefined,
		scrollbackRows: number,
		trackScrollback: boolean,
	): { lines: readonly string[]; revision: number | undefined } {
		const revision = child.getRenderRevision?.();
		if (revision === undefined)
			return this.renderChild(child, key, trackScrollback ? row : undefined, scrollbackRows, row);
		const height = this.heightOf(child, key);
		const zones = this.releasedOutput.get(child)?.zones ?? zonePrefixesOf(this.childRenders.get(child)?.lines ?? []);
		return { lines: reservedRows(height, zones), revision: child.getRenderRevision?.() };
	}

	/**
	 * The longest leading part of last frame's stable prefix whose children are still the same objects
	 * at the same revisions. While the render revision clock has not moved no revisioned component
	 * changed, so only identities are compared.
	 */
	private reusablePrefix(
		from: number,
		to: number,
		key: RenderKey,
		retained: RetainedRanges | undefined,
	): StablePrefix | undefined {
		const prefix = this.stablePrefix;
		if (
			prefix === undefined ||
			prefix.from !== from ||
			prefix.width !== key.width ||
			prefix.capabilities !== key.capabilities ||
			prefix.generation !== key.generation ||
			!sameRanges(prefix.retained, retained)
		) {
			return undefined;
		}
		const clockUnchanged = prefix.clock === currentRenderRevision();
		const limit = Math.min(prefix.children.length, to - from);
		let kept = 0;
		while (kept < limit) {
			const child = this.children[from + kept];
			if (child !== prefix.children[kept]) break;
			if (!clockUnchanged && child.getRenderRevision?.() !== prefix.revisions[kept]) break;
			kept++;
		}
		if (kept === prefix.children.length) return prefix;
		if (kept === 0) return undefined;
		let keptLines = 0;
		for (let index = 0; index < kept; index++) keptLines += prefix.heights[index] ?? 0;
		return {
			...prefix,
			children: prefix.children.slice(0, kept),
			revisions: prefix.revisions.slice(0, kept),
			heights: prefix.heights.slice(0, kept),
			lines: copyLineSources(prefix.lines, prefix.lines.slice(0, keptLines)),
		};
	}

	/**
	 * `row` is the child's frame row where it lives in native scrollback (main screen only); `frameRow` is the row it is
	 * rendered at, so a container inside it can locate itself.
	 */
	private renderChild(
		child: Component,
		key: RenderKey,
		row: number | undefined,
		scrollbackRows: number,
		frameRow: number | undefined = row,
	): { lines: readonly string[]; revision: number | undefined } {
		const revision = child.getRenderRevision?.();
		const scrolled = revision === undefined && row !== undefined ? this.scrolledLiveRows.get(child) : undefined;
		if (
			scrolled !== undefined &&
			scrolled.row === row &&
			scrolled.width === key.width &&
			scrolled.capabilities === key.capabilities &&
			scrolled.generation === key.generation &&
			row + scrolled.lines.length <= scrollbackRows
		) {
			// Native scrollback cannot be repainted in place: changing a row there replays the whole
			// transcript. A live child that scrolled out entirely keeps the rows the terminal shows.
			return { lines: scrolled.lines, revision: undefined };
		}
		if (revision !== undefined) {
			const cached = this.childRenders.get(child);
			if (
				cached !== undefined &&
				cached.revision === revision &&
				cached.width === key.width &&
				cached.capabilities === key.capabilities &&
				cached.generation === key.generation
			) {
				return { lines: cached.lines, revision };
			}
		}
		let lines: string[];
		try {
			lines = renderAtFrameRow(child, key.width, frameRow);
		} catch {
			const componentName = child.constructor.name || "AnonymousComponent";
			return { lines: [`[render error: ${componentName}]`], revision: undefined };
		}
		this.releasedOutput.delete(child);
		// Read the revision again: a component may settle lazily inside render (ThemedText rebuilds there).
		const settled = child.getRenderRevision?.();
		if (settled === undefined) {
			if (row !== undefined) this.scrolledLiveRows.set(child, { ...key, row, lines });
			return { lines, revision: undefined };
		}
		this.childRenders.set(child, { ...key, revision: settled, lines });
		return { lines, revision: settled };
	}

	private scheduleHydration(): void {
		if (this.hydrationScheduled || this.hydrationHalted) return;
		this.hydrationScheduled = true;
		const generation = this.hydrationGeneration;
		setImmediate(() => {
			this.hydrationScheduled = false;
			this.warmNextChunk(generation);
		});
	}

	/**
	 * Warm one bounded chunk of the deferred head. Each child is actually rendered
	 * here so its own line cache is populated off the critical path; the eventual
	 * full-history frame then pays for cache hits instead of one burst of Markdown
	 * work. Without this the deferred cost would merely be moved, not spread.
	 *
	 * A dormant run in the chunk is rebuilt from the session first (asynchronously, see `restored()`): no dormant run is
	 * ever warmed or published. In fullscreen a warmed child far from the viewport drops its output again right away.
	 */
	private warmNextChunk(generation: number): void {
		if (this.hydrationHalted || generation !== this.hydrationGeneration) return;
		if (this.warmedFrom <= this.hydrationFloor) {
			// Nothing below the window is cold: show the warmed range if the last frame still hid it.
			if (this.visibleFrom > this.hydrationFloor) {
				this.visibleFrom = this.hydrationFloor;
				this.requestRender();
			}
			return;
		}

		const chunkEnd = this.warmedFrom;
		const floor = Math.min(this.hydrationFloor, chunkEnd);
		const chunkStart = Math.max(floor, chunkEnd - this.warmChunkSize);
		if (this.restoreDormant(chunkStart, chunkEnd)) return;
		const width = this.lastRenderWidth;
		if (width !== undefined) {
			const key: RenderKey = { width, capabilities: getCapabilities(), generation: this.generation };
			// Discard the lines: this pass exists only to fill each child's cache.
			this.renderRange(chunkStart, chunkEnd, width);
			this.releaseWarmedFar(chunkStart, chunkEnd, key);
		}
		this.warmedFrom = chunkStart;

		if (chunkStart === floor) {
			// Publish the fully warmed history in one atomic height increase.
			this.visibleFrom = floor;
			this.requestRender();
			return;
		}
		this.scheduleHydration();
	}

	/**
	 * Asks the host to rebuild the chunk's dormant runs; true while the chunk holds any, so it is neither warmed nor
	 * published. A lost run (the session could not give its entries back) is not asked for again and stops hydration.
	 */
	private restoreDormant(from: number, to: number): boolean {
		let dormant = false;
		for (let index = from; index < to; index++) {
			const child = this.children[index];
			if (!(child instanceof DormantTranscriptRun)) continue;
			dormant = true;
			if (!child.lost) this.retention?.restore(child);
		}
		return dormant;
	}

	/** Fullscreen: a warmed chunk far from the viewport keeps only its measured heights. */
	private releaseWarmedFar(from: number, to: number, key: RenderKey): void {
		const retained = this.lastRetained;
		if (retained === undefined) return;
		for (let index = from; index < to; index++) {
			const child = this.children[index];
			if (child !== undefined && !isRetained(retained, index)) this.releaseOutput(child, key);
		}
	}

	private cancelHydration(): void {
		// Bumping the generation makes any already-queued macrotask a no-op, so a
		// clear + rebuild cannot warm components that no longer belong to the tree.
		this.hydrationGeneration += 1;
		this.hydrationScheduled = false;
	}
}

/** Placeholder for the marker row in the painted mouse layout; it handles no events. */
const HISTORY_MARKER_SLOT: Component = { render: () => [], invalidate: () => {} };
