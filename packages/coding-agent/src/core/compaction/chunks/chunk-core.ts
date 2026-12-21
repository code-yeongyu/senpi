/**
 * Reference implementation of the append-only compaction chunk log.
 *
 * Pure and dependency-free on purpose: the tla-ts models import these functions directly, and the
 * implementation PR is expected to ship them (same names, same semantics) so the models keep checking
 * the code that runs. Text is abstract here (short ids); the product passes rendered chunk text and a
 * token estimator as `cost`.
 */

export type ChunkKind = "model" | "plain" | "rollup";

/** A verbatim string plus the chunk sequence number it was first recorded under. */
export interface Tagged {
	readonly text: string;
	readonly seq: number;
}

export interface Decision {
	readonly key: string;
	readonly decision: string;
	readonly why?: string;
	/** @deprecated compatibility alias for older logs */
	readonly value?: string;
	readonly seq: number;
}

/** A unit of work, identified by a code-assigned id so Done can cancel Todo without text matching. */
export interface WorkItem {
	readonly id: string;
	readonly text?: string;
	readonly seq: number;
}

export interface Chunk {
	/** Highest sequence number this chunk covers. Unique and strictly increasing by position. */
	readonly seq: number;
	/** Lowest sequence number this chunk covers. Equals `seq` unless the chunk is a rollup. */
	readonly lo: number;
	readonly kind: ChunkKind;
	/** Verbatim slice of the user's opening request. Non-empty on the head chunk only. */
	readonly anchor: string;
	readonly goal: readonly Tagged[];
	readonly decisions: readonly Decision[];
	readonly facts: readonly Tagged[];
	readonly done: readonly WorkItem[];
	readonly todo: readonly WorkItem[];
	readonly forbidden: readonly Tagged[];
	/** Body of a chunk whose model output failed validation twice, kept verbatim. */
	readonly opaque: readonly Tagged[];
	/** Visible tombstone: how many items the budget cap evicted from this chunk. */
	readonly evicted: number;
	readonly readFiles?: readonly string[];
	readonly modifiedFiles?: readonly string[];
}

/** One validated model answer: the six slots, plus raw text when validation fell back to plain text. */
export interface Slots {
	readonly goal: readonly string[];
	readonly decisions: readonly {
		readonly key: string;
		readonly decision?: string;
		readonly why?: string;
		readonly value?: string;
	}[];
	readonly facts: readonly string[];
	readonly done: readonly (string | { readonly id: string; readonly text?: string })[];
	readonly todo: readonly (string | { readonly id: string; readonly text?: string })[];
	readonly forbidden: readonly string[];
	readonly opaque: readonly string[];
}

export interface BudgetConfig {
	/** More live chunks than this rolls the oldest `batch` into one. */
	readonly maxLive: number;
	readonly batch: number;
	/** Hard cap on the whole summary: floor(0.60 * contextWindow) in the product. */
	readonly cap: number;
	/** Where eviction stops once the cap forced it, so the next append does not evict again. */
	readonly lowWater: number;
}

export interface Enforced {
	readonly log: readonly Chunk[];
	/** Items removed by the cap, one ledger line each. Persisted with the compaction entry. */
	readonly evicted: readonly string[];
}

const utf8Bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const utf8ByteLength = (text: string): number => utf8Bytes(text).byteLength;

/** Truncate by UTF-8 bytes without splitting a code point, with a visible omission marker. */
export const truncateUtf8 = (text: string, maxBytes = 4096): string => {
	if (utf8ByteLength(text) <= maxBytes) return text;
	const marker = "… [truncated]";
	const budget = Math.max(0, maxBytes - utf8ByteLength(marker));
	let end = Math.min(text.length, budget);
	while (end > 0 && utf8ByteLength(text.slice(0, end)) > budget) end--;
	return `${text.slice(0, end)}${marker}`;
};

export const buildChunk = (seq: number, slots: Slots, anchor: string): Chunk => {
	const tag = (text: string): Tagged => ({ text, seq });
	const work = (item: string | { readonly id: string; readonly text?: string }): WorkItem =>
		typeof item === "string" ? { id: item, seq } : { id: item.id, text: item.text, seq };
	return {
		seq,
		lo: seq,
		kind: slots.opaque.length > 0 ? "plain" : "model",
		anchor,
		goal: slots.goal.map(tag),
		decisions: slots.decisions.map((decision) => ({
			key: decision.key,
			decision: decision.decision ?? decision.value ?? "",
			why: decision.why,
			seq,
		})),
		facts: slots.facts.map(tag),
		// A chunk that lists one id under both Done and Todo is settled here: Done wins.
		done: slots.done.map(work),
		todo: slots.todo
			.filter((item) => {
				const id = typeof item === "string" ? item : item.id;
				return !slots.done.some((done) => (typeof done === "string" ? done : done.id) === id);
			})
			.map(work),
		forbidden: slots.forbidden.map(tag),
		opaque: slots.opaque.map(tag),
		evicted: 0,
	};
};

/** Exact-text union. A repeated string keeps its newest occurrence; nothing is paraphrased or merged. */
const unionByText = (items: readonly Tagged[]): Tagged[] =>
	items.filter((item, index) => items.findLastIndex((other) => other.text === item.text) === index);

/** Newer supersedes older: one decision per key, the one with the highest sequence number. */
const newestPerKey = (decisions: readonly Decision[]): Decision[] =>
	decisions.filter((decision, index) => decisions.findLastIndex((other) => other.key === decision.key) === index);

const newest = (items: readonly WorkItem[], id: string): number =>
	items.reduce((seq, item) => (item.id === id && item.seq > seq ? item.seq : seq), 0);

/** Done removes Todo: an id ends in the state of its newest mention, and Done wins a tie. */
const reconcile = (done: readonly WorkItem[], todo: readonly WorkItem[]): { done: WorkItem[]; todo: WorkItem[] } => {
	const ids = [...done, ...todo].map((item) => item.id).filter((id, index, all) => all.indexOf(id) === index);
	const bySeq = (left: WorkItem, right: WorkItem): number => left.seq - right.seq;
	const settled = ids.map((id) => ({ id, doneSeq: newest(done, id), todoSeq: newest(todo, id) }));
	return {
		done: settled
			.filter((item) => item.doneSeq >= item.todoSeq)
			.map((item) => ({ id: item.id, seq: item.doneSeq }))
			.sort(bySeq),
		todo: settled
			.filter((item) => item.doneSeq < item.todoSeq)
			.map((item) => ({ id: item.id, seq: item.todoSeq }))
			.sort(bySeq),
	};
};

/** Merge consecutive chunks without a model call. Lossless for Goal, Facts, Forbidden and opaque text. */
export const rollup = (batch: readonly Chunk[]): Chunk => {
	const first = batch[0];
	const last = batch[batch.length - 1];
	if (first === undefined || last === undefined) throw new Error("rollup needs at least one chunk");
	const work = reconcile(
		batch.flatMap((chunk) => chunk.done),
		batch.flatMap((chunk) => chunk.todo),
	);
	return {
		seq: last.seq,
		lo: first.lo,
		kind: "rollup",
		anchor: first.anchor,
		goal: unionByText(batch.flatMap((chunk) => chunk.goal)),
		decisions: newestPerKey(batch.flatMap((chunk) => chunk.decisions)),
		facts: unionByText(batch.flatMap((chunk) => chunk.facts)),
		done: work.done,
		todo: work.todo,
		forbidden: unionByText(batch.flatMap((chunk) => chunk.forbidden)),
		opaque: batch.flatMap((chunk) => chunk.opaque),
		evicted: batch.reduce((count, chunk) => count + chunk.evicted, 0),
	};
};

/** The decision a reader must follow for `key`: the newest one anywhere in the log. */
export const decisionFor = (log: readonly Chunk[], key: string): Decision | undefined =>
	newestPerKey(log.flatMap((chunk) => chunk.decisions)).find((decision) => decision.key === key);

/** Open and finished work across the whole log, after Done-removes-Todo. */
export const resolveWork = (log: readonly Chunk[]): { done: WorkItem[]; todo: WorkItem[] } =>
	reconcile(
		log.flatMap((chunk) => chunk.done),
		log.flatMap((chunk) => chunk.todo),
	);

/** Eviction order under the hard cap. Forbidden goes last and only when nothing else is left; the anchor never goes. */
const EVICTION_ORDER = ["done", "opaque", "facts", "decisions", "goal", "todo"] as const;
type EvictableSlot = (typeof EVICTION_ORDER)[number] | "forbidden";

const pickVictim = (head: Chunk, allowForbidden: boolean): EvictableSlot | undefined => {
	const slot = EVICTION_ORDER.find((name) => head[name].length > 0);
	if (slot !== undefined) return slot;
	return allowForbidden && head.forbidden.length > 0 ? "forbidden" : undefined;
};

const label = (item: Tagged | Decision | WorkItem): string => {
	if ("text" in item && item.text !== undefined) return item.text;
	if ("key" in item) return `${item.key}=${item.decision}${item.why ? ` (${item.why})` : ""}`;
	if ("id" in item) return item.id;
	return item.text;
};

/** Remove the oldest item of `slot` and return its ledger line. Lists are kept in ascending seq order. */
const evictOldest = (head: Chunk, slot: EvictableSlot): { head: Chunk; line: string } => {
	const [victim, ...rest] = head[slot];
	if (victim === undefined) throw new Error(`nothing to evict from ${slot}`);
	return {
		head: { ...head, [slot]: rest, evicted: head.evicted + 1 },
		line: `${slot}:${label(victim)}@${victim.seq}`,
	};
};

/**
 * Bring a log that just received one appended chunk back inside its bounds, in code only.
 *
 * 1. Too many live chunks: roll the oldest `batch` into one. Nothing is lost.
 * 2. Over the hard cap: roll everything into one chunk (still nothing lost), then evict oldest-first in
 *    EVICTION_ORDER until the cap holds, and on down to `lowWater` so the next append does not evict again.
 *    Every eviction returns a ledger line and raises the head's visible tombstone count.
 *
 * A log already inside its bounds comes back unchanged, which is what makes replay idempotent.
 */
export const enforce = (log: readonly Chunk[], config: BudgetConfig, cost: (chunk: Chunk) => number): Enforced => {
	let out = [...log];
	const evicted: string[] = [];
	const total = (): number => out.reduce((sum, chunk) => sum + cost(chunk), 0);
	const evict = (allowForbidden: boolean): boolean => {
		const head = out[0];
		const slot = head === undefined ? undefined : pickVictim(head, allowForbidden);
		if (head === undefined || slot === undefined) return false;
		const result = evictOldest(head, slot);
		out = [result.head, ...out.slice(1)];
		evicted.push(result.line);
		return true;
	};

	if (out.length > config.maxLive) out = [rollup(out.slice(0, config.batch)), ...out.slice(config.batch)];
	if (total() <= config.cap) return { log: out, evicted };

	out = [rollup(out)];
	if (total() <= config.cap) return { log: out, evicted };
	while (total() > config.cap && evict(true)) {}
	while (total() > config.lowWater && evict(false)) {}
	return { log: out, evicted };
};
