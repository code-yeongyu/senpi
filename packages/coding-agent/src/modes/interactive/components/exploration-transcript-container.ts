import {
	type Component,
	Container,
	claimFrameRow,
	currentRenderRevision,
	renderAtFrameRow,
	Spacer,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { CustomEntryComponent } from "./custom-entry.ts";
import { type ExplorationCall, explorationCall } from "./exploration-call.ts";
import { ExplorationGroup } from "./exploration-group.ts";
import { projectRulesOfCall } from "./exploration-rules.ts";
import {
	ProgressiveTranscriptContainer,
	type ProgressiveTranscriptOptions,
	type ReleasedTranscriptChild,
	type TranscriptRetention,
} from "./progressive-transcript-container.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";
import { DormantTranscriptRun, type TranscriptMaterializer } from "./transcript-run.ts";

/** Dormant runs rebuilt at once; the rest wait their turn, so rebuilding a huge history never floods the session reader. */
const RESTORE_CONCURRENCY = 4;

type Projection = {
	readonly source: readonly Component[];
	readonly clock: number;
	readonly projected: Component[];
	/** Per source child, what projecting read from it besides its identity (see `projectionMark`). */
	readonly marks: readonly (number | undefined)[];
	/** Per projected item, the index of the source child it starts at. */
	readonly starts: readonly number[];
};

/**
 * What projecting reads from `child` besides its identity: a card's exploration call, an answer's detail role and a
 * custom entry's rules change only with their render revisions. NaN (equal to nothing) when there is no revision: a
 * live card is read again every time.
 */
function projectionMark(child: Component): number | undefined {
	if (
		child instanceof ToolExecutionComponent ||
		child instanceof AssistantMessageComponent ||
		child instanceof CustomEntryComponent
	) {
		return child.getRenderRevision() ?? Number.NaN;
	}
	return undefined;
}

/**
 * Original children remain the lifecycle/ID/anchor model. A non-owning projection groups their
 * presentation before progressive hydration, so compact frames never render hidden tool results.
 * Re-projecting also handles partial args, late text, and visibility changes without moving cards.
 *
 * With a materializer installed it also owns the transcript's dormant runs: whole rebuildable segments above the
 * main-screen window are replaced by one `DormantTranscriptRun` each, and a run that must be shown again (fullscreen,
 * see `materializeAll`) is rebuilt from the session and spliced back in its place before anything paints it.
 */
export class ExplorationTranscriptContainer extends Container implements TranscriptRetention {
	private readonly display: ProgressiveTranscriptContainer;
	private groups = new WeakMap<ToolExecutionComponent, ExplorationGroup>();
	/** A card's exploration call is a function of its state, so it is recomputed only after the card changes. */
	private calls = new WeakMap<
		ToolExecutionComponent,
		{ readonly revision: number; readonly call: ExplorationCall | undefined }
	>();

	/** Last projection; its items before the first changed child are reused (see `project`). */
	private projection: Projection | undefined;

	private materializer: TranscriptMaterializer | undefined;
	private readonly restoring = new Set<DormantTranscriptRun>();
	private restoreQueue: DormantTranscriptRun[] = [];
	/** Callers waiting for a run to land or be given up (`materializeAll`). */
	private landingWaiters = new Map<DormantTranscriptRun, (() => void)[]>();
	/** While `materializeAll` rebuilds the whole transcript, nothing is made dormant. */
	private releasesHeld = 0;

	private readonly requestRender: () => void;

	constructor(options: ProgressiveTranscriptOptions) {
		super();
		this.requestRender = options.requestRender;
		this.display = new ProgressiveTranscriptContainer(options);
	}

	private stopGroupAnimations(children: readonly Component[] = this.display.children): void {
		for (const child of children) if (child instanceof ExplorationGroup) child.stopAnimation();
	}

	/**
	 * Lets settled segments above the main-screen window go dormant and be rebuilt from the session; `undefined` keeps
	 * every child mounted.
	 */
	setMaterializer(materializer: TranscriptMaterializer | undefined): void {
		this.materializer = materializer;
		this.display.setRetention(materializer === undefined ? undefined : this);
	}

	override renderedChildren(width: number) {
		return this.display.renderedChildren(width);
	}

	override render(width: number): string[] {
		this.display.children = this.project();
		return renderAtFrameRow(this.display, width, claimFrameRow(this));
	}

	/**
	 * Grouping reads card state (exploration call, detail text, rules). Every such change moves the
	 * render revision clock, so an unmoved clock over the same children proves the grouping is unchanged.
	 */
	private project(): Component[] {
		const memo = this.projection;
		const clock = currentRenderRevision();
		if (memo && memo.clock === clock && sameComponents(memo.source, this.children)) {
			return memo.projected;
		}
		const children = this.children;
		// Children before the first one whose identity or projected state changed project as they did. A projected item
		// starts with no group open, so the projection restarts at the item holding the child before the first changed
		// one (which the changed child may join) and keeps every item before it.
		let unchanged = 0;
		if (memo !== undefined) {
			const limit = Math.min(memo.source.length, children.length);
			while (unchanged < limit) {
				const child = children[unchanged];
				if (child === undefined || child !== memo.source[unchanged]) break;
				if (projectionMark(child) !== memo.marks[unchanged]) break;
				unchanged++;
			}
			if (unchanged === children.length && unchanged === memo.source.length) {
				this.projection = { ...memo, clock };
				return memo.projected;
			}
		}
		let item = 0;
		if (memo !== undefined && unchanged > 0) {
			item = Math.max(0, memo.starts.length - 1);
			while (item > 0 && (memo.starts[item] ?? 0) > unchanged - 1) item--;
		}
		const from = memo?.starts[item] ?? 0;
		const projected: Component[] = memo === undefined ? [] : memo.projected.slice(0, item);
		const starts: number[] = memo === undefined ? [] : memo.starts.slice(0, item);
		const marks: (number | undefined)[] = memo === undefined ? [] : memo.marks.slice(0, from);
		let group: ExplorationGroup | undefined;
		let members: Component[] = [];
		let calls: ExplorationGroup["calls"] = [];
		let rules: string[] = [];
		// Members are handed to the group once it is complete: per added member it rescanned the group.
		const closeGroup = (): void => {
			group?.setMembers(members, calls, rules);
			group = undefined;
		};
		for (let index = from; index < children.length; index++) {
			const child = children[index];
			marks.push(child === undefined ? undefined : projectionMark(child));
			if (child === undefined) continue;
			const call = child instanceof ToolExecutionComponent ? this.explorationCallOf(child) : undefined;
			if (child instanceof ToolExecutionComponent && call) {
				if (!group) {
					group = this.groups.get(child) ?? new ExplorationGroup(this.requestRender);
					this.groups.set(child, group);
					projected.push(group);
					starts.push(index);
					members = [];
					calls = [];
					rules = [];
				}
				members.push(child);
				calls.push({ component: child, call });
				continue;
			}
			const childRules =
				group && child instanceof CustomEntryComponent ? projectRulesOfCall(child, calls) : undefined;
			if (group && child instanceof AssistantMessageComponent && child.isExplorationDetail) {
				members.push(child);
			} else if (group && childRules) {
				members.push(child);
				rules = [...rules, ...childRules];
			} else {
				closeGroup();
				projected.push(child);
				starts.push(index);
			}
		}
		closeGroup();
		if (memo !== undefined) {
			const current = new Set(projected);
			this.stopGroupAnimations(memo.projected.filter((shown) => !current.has(shown)));
		}
		this.projection = { source: [...children], clock: currentRenderRevision(), projected, marks, starts };
		return projected;
	}

	override handleMouse(event: TuiMouseEvent) {
		return this.display.handleMouse(event);
	}

	private explorationCallOf(child: ToolExecutionComponent): ExplorationCall | undefined {
		const revision = child.getRenderRevision();
		if (revision === undefined) return explorationCall(child);
		const cached = this.calls.get(child);
		if (cached?.revision === revision) return cached.call;
		const call = explorationCall(child);
		this.calls.set(child, { revision, call });
		return call;
	}

	/**
	 * Replaces every whole rebuildable segment among `released` (display children above the main-screen window) with one
	 * dormant run that keeps its rebuild source and the number of messages it showed.
	 */
	release(released: readonly ReleasedTranscriptChild[]): void {
		const materializer = this.materializer;
		if (materializer === undefined || released.length === 0 || this.releasesHeld > 0) return;
		const shownIn = new Map<Component, ReleasedTranscriptChild>();
		for (const entry of released) {
			const members = entry.child instanceof ExplorationGroup ? entry.child.children : [entry.child];
			for (const member of members) shownIn.set(member, entry);
		}
		const replacements: {
			readonly at: number;
			readonly length: number;
			readonly run: DormantTranscriptRun;
			readonly displayAt: number;
			readonly displayCount: number;
		}[] = [];
		for (let index = 0; index < this.children.length; index++) {
			const child = this.children[index];
			if (child === undefined || !shownIn.has(child)) continue;
			const segment = materializer.segmentOf(child);
			if (segment === undefined || segment.children[0] !== child) continue;
			const members = new Set(segment.children);
			const shown: ReleasedTranscriptChild[] = [];
			let whole = true;
			for (let offset = 0; offset < segment.children.length && whole; offset++) {
				const member = this.children[index + offset];
				const entry = member === undefined ? undefined : shownIn.get(member);
				whole = member === segment.children[offset] && entry !== undefined;
				if (whole && entry !== undefined && shown.at(-1) !== entry) shown.push(entry);
			}
			// A group that also shows children outside the segment would lose them: such a segment stays mounted.
			whole &&= shown.every(
				({ child: shownChild }) =>
					!(shownChild instanceof ExplorationGroup) || shownChild.children.every((member) => members.has(member)),
			);
			const firstShown = shown[0];
			if (!whole || firstShown === undefined) continue;
			const messageCount = shown.filter(({ child: shownChild }) => !(shownChild instanceof Spacer)).length;
			replacements.push({
				at: index,
				length: segment.children.length,
				run: new DormantTranscriptRun(segment.source, messageCount),
				displayAt: firstShown.index,
				displayCount: shown.length,
			});
			index += segment.children.length - 1;
		}
		if (replacements.length === 0) return;
		// Last first, so the indices of the earlier replacements still hold.
		for (const { at, length, run, displayAt, displayCount } of replacements.reverse()) {
			for (const removed of this.children.splice(at, length, run)) removed.dispose?.();
			materializer.released(run.source);
			this.display.noteSplice(displayAt, displayCount, 1);
		}
		this.projection = undefined;
		this.display.children = this.project();
	}

	/**
	 * Rebuilds every dormant run from the session, then runs `next` with none left; nothing goes dormant in between, and
	 * the main screen keeps painting its window meanwhile. Fullscreen shows the whole transcript, so the interactive mode
	 * switches to it from `next`: fullscreen never holds a dormant run. `next` runs at once when nothing is dormant. A run
	 * the session cannot give back (`lost`) stays dormant, and hydration never publishes it.
	 */
	async materializeAll(next: () => void): Promise<void> {
		this.releasesHeld++;
		try {
			let runs = this.rebuildableRuns();
			while (runs.length > 0) {
				await Promise.all(runs.map((run) => this.landing(run)));
				runs = this.rebuildableRuns();
			}
			next();
		} finally {
			this.releasesHeld--;
			// What landed sits above the main-screen window: the main screen offers it again whenever it paints next.
			this.display.offerHeadAgain();
		}
	}

	private rebuildableRuns(): DormantTranscriptRun[] {
		return this.children.filter(
			(child): child is DormantTranscriptRun => child instanceof DormantTranscriptRun && !child.lost,
		);
	}

	private landing(run: DormantTranscriptRun): Promise<void> {
		return new Promise((resolve) => {
			this.landingWaiters.set(run, [...(this.landingWaiters.get(run) ?? []), resolve]);
			this.restore(run);
			// Nothing lands for a run that is lost, no longer mounted, or that no materializer can rebuild.
			if (this.materializer === undefined || run.lost || !this.children.includes(run)) this.settleLanding(run);
		});
	}

	private settleLanding(run: DormantTranscriptRun): void {
		const waiters = this.landingWaiters.get(run);
		this.landingWaiters.delete(run);
		for (const resolve of waiters ?? []) resolve();
	}

	private settleAllLandings(): void {
		const waiters = [...this.landingWaiters.values()].flat();
		this.landingWaiters = new Map();
		for (const resolve of waiters) resolve();
	}

	/** Rebuilds `run` from the session in the background; nothing shows it until it has landed. */
	restore(run: DormantTranscriptRun): void {
		if (this.materializer === undefined || run.lost || this.restoring.has(run) || this.restoreQueue.includes(run)) {
			return;
		}
		this.restoreQueue.push(run);
		this.pumpRestores();
	}

	private pumpRestores(): void {
		const materializer = this.materializer;
		while (materializer !== undefined && this.restoring.size < RESTORE_CONCURRENCY) {
			const run = this.restoreQueue.shift();
			if (run === undefined) return;
			if (!this.children.includes(run)) {
				this.settleLanding(run);
				continue;
			}
			this.restoring.add(run);
			materializer.rebuild(run.source).then(
				(segment) => this.landRestore(run, segment?.children),
				() => this.landRestore(run, undefined),
			);
		}
	}

	private landRestore(run: DormantTranscriptRun, children: readonly Component[] | undefined): void {
		this.restoring.delete(run);
		const index = this.children.indexOf(run);
		// A cleared or rebuilt transcript no longer holds the run: what was rebuilt for it is dropped.
		if (index < 0) {
			for (const child of children ?? []) child.dispose?.();
		} else if (children === undefined) {
			run.lost = true;
			this.display.restored();
		} else {
			const displayAt = this.display.children.indexOf(run);
			const next = displayAt < 0 ? undefined : this.display.children[displayAt + 1];
			const shownBefore = this.display.children.length;
			this.children.splice(index, 1, ...children);
			this.materializer?.landed(run.source);
			this.projection = undefined;
			this.display.children = this.project();
			if (displayAt >= 0) {
				const nextAt = next === undefined ? -1 : this.display.children.indexOf(next);
				const added = nextAt >= 0 ? nextAt - displayAt : this.display.children.length - shownBefore + 1;
				this.display.noteSplice(displayAt, 1, added);
			}
			this.display.restored();
		}
		this.settleLanding(run);
		this.pumpRestores();
	}

	/** Figures for the memory report: transcript children, dormant runs among them, and the lines the transcript holds. */
	transcriptFigures(): Readonly<Record<string, number>> {
		let dormant = 0;
		let dormantEntries = 0;
		for (const child of this.children) {
			if (!(child instanceof DormantTranscriptRun)) continue;
			dormant++;
			dormantEntries += child.source.entryCount;
		}
		return {
			children: this.children.length,
			materialized: this.children.length - dormant,
			dormant,
			dormantEntries,
			retainedLines: this.display.retainedLines(),
		};
	}

	/** Theme and capability changes reach the original children; the painted projection's cache must drop too. */
	override invalidate(): void {
		this.display.invalidateCache();
		this.calls = new WeakMap();
		super.invalidate();
	}

	override clear(): void {
		this.stopGroupAnimations();
		this.display.detachAll();
		this.groups = new WeakMap();
		this.projection = undefined;
		this.restoreQueue = [];
		this.settleAllLandings();
		super.clear();
		this.materializer?.cleared();
	}

	override detachAll(): void {
		this.stopGroupAnimations();
		this.display.detachAll();
		this.groups = new WeakMap();
		this.projection = undefined;
		this.restoreQueue = [];
		this.settleAllLandings();
		super.detachAll();
	}

	override dispose(): void {
		this.stopGroupAnimations();
		this.display.detachAll();
		this.display.dispose();
		this.restoreQueue = [];
		this.settleAllLandings();
		super.dispose();
	}
}

function sameComponents(left: readonly Component[], right: readonly Component[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}
