import type { WakeSourceStateEvent } from "../monitor-state-event.ts";
import type { ResumptionChannelCounts } from "./monitor-continuation-types.ts";

/**
 * Sources whose channels senpi watches itself. Any other source is watched only while its reports carry `stalled`, also
 * when it is empty: that list says that its publisher looks for channels that can no longer deliver.
 */
const WATCHED_SOURCES: ReadonlySet<string> = new Set(["terminal-monitors", "terminal-background-sessions"]);

/** Channels that can deliver, and the ids of those that no longer can. */
type Channels = { readonly live: number; readonly stalled: ReadonlySet<string> };
/** One producer's channels. `awaited`: the count is the parked wait's, the source has not reported since the start. */
type Source = Channels & {
	readonly children: boolean;
	readonly awaited: boolean;
	readonly watched: boolean;
};
type Loss = { readonly from: number; readonly to: number };

/**
 * What a goal waits for. A wait may stay silent only while each of its channels can still deliver, so this owner also
 * keeps what the model has to hear: a channel that stalled, one that has been silent for long, a source that did not
 * come back after a restart, and a count that fell without anything being delivered.
 */
export class WaitChannels {
	readonly #sources = new Map<string, Source>();
	readonly #losses = new Map<string, Loss>();
	#totalBeforeLoss = 0;
	/** Notices by channel; each is told once, and again only after the channel was fine in between. */
	readonly #notices = new Map<string, { readonly source: string; readonly text: string }>();
	#told = new Set<string>();

	report(source: string, activeCount: number, event?: WakeSourceStateEvent): void {
		const before = this.#sources.get(source) ?? { live: 0, stalled: new Set<string>(), awaited: false };
		const totalBefore = this.total();
		const stalled = event?.stalled ?? [];
		const now: Channels = {
			live: Math.max(0, activeCount - stalled.length),
			stalled: new Set(stalled.map((item) => item.id)),
		};
		const children = event?.kind === "children" || (event?.kind === undefined && source === "senpi-task");
		const watched = WATCHED_SOURCES.has(source) || event?.stalled !== undefined;
		this.#sources.set(source, { ...now, children, awaited: false, watched });
		const notices = new Map<string, string>([
			...stalled.map(
				(item) => [stalledKey(source, item.id), `${label(item)} can no longer deliver: ${item.reason}.`] as const,
			),
			...(event?.silent ?? []).map(
				(item) =>
					[
						`silent:${source}:${item.id}:${item.sinceMs}`,
						`${label(item)} has produced nothing since ${new Date(item.sinceMs).toISOString()}. It may still be working: look at it.`,
					] as const,
			),
		]);
		for (const [key, notice] of this.#notices)
			if (notice.source === source && !notices.has(key)) {
				this.#notices.delete(key);
				this.#told.delete(key);
			}
		for (const [key, text] of notices) this.#notices.set(key, { source, text });
		// The wait is over, and what its last channels had to say may still be on the way: a monitor holds its lines back
		// for a moment. Only after a restart can nothing come any more.
		if (this.total() === 0 && !before.awaited) this.#losses.clear();
		else if (someVanished(before, now)) {
			if (this.#losses.size === 0) this.#totalBeforeLoss = totalBefore;
			this.#losses.set(source, { from: this.#losses.get(source)?.from ?? before.live, to: now.live });
		} else if (now.live >= (this.#losses.get(source)?.from ?? 0)) this.#losses.delete(source);
	}

	/** After a restart: the parked wait's sources count as live until they report, and one that reported less has lost some. */
	expect(parked: ResumptionChannelCounts, told: readonly string[]): void {
		this.#told = new Set(told);
		for (const [source, from] of Object.entries(parked)) {
			const known = this.#sources.get(source);
			const prefix = stalledKey(source, "");
			const before: Channels = {
				live: from,
				stalled: new Set(told.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))),
			};
			if (known === undefined)
				// The parked wait was as long as its sources allowed; what this source allows now is decided by its report.
				this.#sources.set(source, {
					...before,
					children: source === "senpi-task",
					awaited: from > 0,
					watched: true,
				});
			else if (someVanished(before, known)) this.#losses.set(source, { from, to: known.live });
		}
		this.#totalBeforeLoss = Object.values(parked).reduce((total, count) => total + count, 0);
	}

	awaitsReports(): boolean {
		return [...this.#sources.values()].some((source) => source.awaited);
	}

	/** Sources that never reported after the restart cannot be waited for any longer. */
	giveUpOnUnreported(): void {
		for (const [source, state] of this.#sources) {
			if (!state.awaited) continue;
			this.#sources.set(source, { ...state, live: 0, awaited: false });
			this.#notices.set(`unreported:${source}`, {
				source,
				text: `${source} has not reported since the session started again.`,
			});
		}
	}

	/** A turn heard by itself that these channels stalled: their own notice was among its messages. */
	noteTold(source: string, ids: readonly string[]): void {
		for (const id of ids) this.#told.add(stalledKey(source, id));
	}

	/** A count that fell is explained by the turn that starts now. */
	explainLosses(): void {
		this.#losses.clear();
	}

	hasUntoldNotice(): boolean {
		return [...this.#notices.keys()].some((key) => !this.#told.has(key));
	}

	/** Something else may have taken a lost channel's place, such as the queue that holds its result. */
	hasLoss(): boolean {
		return this.#losses.size > 0 && this.total() < this.#totalBeforeLoss;
	}

	/** What the next continuation has to say, each line once. */
	takeNotices(): string[] {
		const texts = [...this.#notices].filter(([key]) => !this.#told.has(key)).map(([, notice]) => notice.text);
		for (const key of this.#notices.keys()) this.#told.add(key);
		if (this.hasLoss())
			for (const [source, loss] of this.#losses)
				texts.push(`${source} went from ${loss.from} to ${loss.to} live channels and delivered nothing.`);
		this.#losses.clear();
		return texts;
	}

	told(): readonly string[] {
		return [...this.#told];
	}

	count(source: string): number {
		return this.#sources.get(source)?.live ?? 0;
	}

	total(): number {
		let total = 0;
		for (const source of this.#sources.values()) total += source.live;
		return total;
	}

	/** Whether every live channel is watched. Only then does silence mean that nothing happened. */
	allWatched(): boolean {
		return [...this.#sources.values()].every((source) => source.live === 0 || source.watched);
	}

	children(): number {
		let total = 0;
		for (const source of this.#sources.values()) if (source.children) total += source.live;
		return total;
	}

	snapshot(): ResumptionChannelCounts {
		return Object.fromEntries(
			[...this.#sources]
				.map(([source, state]) => [source, state.live] as const)
				.sort(([left], [right]) => left.localeCompare(right)),
		);
	}

	live(): string[] {
		return [...this.#sources]
			.filter(([, state]) => state.live > 0)
			.map(([source]) => source)
			.sort();
	}

	clear(): void {
		this.#sources.clear();
		this.#losses.clear();
		this.#notices.clear();
		this.#told.clear();
	}
}

/** Whether live channels are gone without a word. One that stalled in between is not: its own notice names it. */
function someVanished(before: Channels, now: Channels): boolean {
	const newlyStalled = [...now.stalled].filter((id) => !before.stalled.has(id)).length;
	return now.live + newlyStalled < before.live;
}

function stalledKey(source: string, id: string): string {
	return `stalled:${source}:${id}`;
}

function label(item: { readonly id: string; readonly description?: string }): string {
	return item.description === undefined ? item.id : `${item.id} (${item.description})`;
}
