/**
 * Data-plane model: the chunk log under repeated compaction.
 *
 * One action, `compact`, appends one chunk built from one model answer and then enforces the bounds, as a
 * single atomic commit (one appended session entry in the product). The checker tries every answer in the
 * profile at every step.
 *
 * Left out: chunk text and token estimates (abstract unit costs), the model call itself (see
 * compaction-lifecycle.tla.ts), branching (each branch path carries its own log).
 */
import {
	buildChunk,
	decisionFor,
	enforce,
	resolveWork,
	type BudgetConfig,
	type Chunk,
	type Slots,
} from "./chunk-core.ts";

type Op =
	| "fact:f1"
	| "fact:f2"
	| "forbid:x1"
	| "forbid:x2"
	| "forbid:x3"
	| "dec:k=a"
	| "dec:k=b"
	| "todo:t1"
	| "done:t1"
	| "both:t1"
	| "goal:g1"
	| "raw";

interface Profile {
	readonly budget: BudgetConfig;
	readonly maxSeq: number;
	readonly ops: readonly Op[];
}

const PROFILES = {
	/** Every slot kind, small bounds: rollups and cap evictions both happen within five compactions. */
	scaled: {
		budget: { maxLive: 3, batch: 2, cap: 7, lowWater: 5 },
		maxSeq: 5,
		ops: ["fact:f1", "fact:f2", "forbid:x1", "dec:k=a", "dec:k=b", "todo:t1", "done:t1", "raw"],
	},
	/** The shipped rollup shape (8 live chunks, oldest 5 merged) over thirteen compactions. */
	production: {
		budget: { maxLive: 8, batch: 5, cap: 24, lowWater: 19 },
		maxSeq: 13,
		ops: ["fact:f1", "raw"],
	},
	/** A cap so tight that only Forbidden is left to evict: the last-resort path. */
	pressure: {
		budget: { maxLive: 3, batch: 2, cap: 5, lowWater: 4 },
		maxSeq: 5,
		ops: ["forbid:x1", "forbid:x2", "forbid:x3", "fact:f1", "both:t1", "goal:g1"],
	},
} satisfies Record<string, Profile>;

const PROFILE: Profile = PROFILES.scaled;
const BUDGET = PROFILE.budget;
const ANCHOR = "A";

const unitCost = (chunk: Chunk): number =>
	1 +
	(chunk.anchor === "" ? 0 : 1) +
	chunk.goal.length +
	chunk.decisions.length +
	chunk.facts.length +
	chunk.done.length +
	chunk.todo.length +
	chunk.forbidden.length +
	2 * chunk.opaque.length +
	(chunk.evicted > 0 ? 1 : 0);

const totalCost = (chunks: readonly Chunk[]): number => chunks.reduce((sum, chunk) => sum + unitCost(chunk), 0);
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

const slotsFor = (op: Op, seq: number): Slots => {
	const [kind, value = ""] = op.split(":");
	const [key = "", choice = ""] = value.split("=");
	return {
		goal: kind === "goal" ? [value] : [],
		decisions: kind === "dec" ? [{ key, value: choice }] : [],
		facts: kind === "fact" ? [value] : [],
		done: kind === "done" || kind === "both" ? [value] : [],
		todo: kind === "todo" || kind === "both" ? [value] : [],
		forbidden: kind === "forbid" ? [value] : [],
		opaque: kind === "raw" ? [`r${seq}`] : [],
	};
};

let log: Chunk[] = [];
let nextSeq = 1;
let ledger: string[] = [];

// History variables: what every compaction ever recorded, kept outside the log so loss is observable.
let built: Chunk | null = null;
let everFacts: string[] = [];
let everForbidden: string[] = [];
let everOpaque: string[] = [];
let lastDecision: { value: string; seq: number } | null = null;
let lastWork: { state: "todo" | "done"; seq: number } | null = null;

export const compact = (op: Op) => {
	if (nextSeq > PROFILE.maxSeq || !PROFILE.ops.includes(op)) return;
	const seq = nextSeq;
	const slots = slotsFor(op, seq);
	const chunk = buildChunk(seq, slots, log.length === 0 ? ANCHOR : "");
	const enforced = enforce([...log, chunk], BUDGET, unitCost);

	built = chunk;
	log = [...enforced.log];
	ledger = [...ledger, ...enforced.evicted];
	nextSeq = seq + 1;

	everFacts = [...new Set([...everFacts, ...slots.facts])].sort();
	everForbidden = [...new Set([...everForbidden, ...slots.forbidden])].sort();
	everOpaque = [...everOpaque, ...slots.opaque];
	const decision = slots.decisions[0];
	if (decision !== undefined) lastDecision = { value: decision.decision ?? decision.value ?? "", seq };
	if (slots.done.length > 0) lastWork = { state: "done", seq };
	else if (slots.todo.length > 0) lastWork = { state: "todo", seq };
};

const ledgered = (slot: string, name: string): boolean => ledger.some((line) => line.startsWith(`${slot}:${name}@`));
const live = (pick: (chunk: Chunk) => readonly { text: string }[]): string[] =>
	log.flatMap((chunk) => pick(chunk).map((item) => item.text));

/** The summary never exceeds the hard cap (60% of the window in the product). */
export const budgetCap = () => totalCost(log) <= BUDGET.cap;

export const liveChunksBounded = () => log.length <= BUDGET.maxLive;

/** Sequence numbers are never reused or reordered: chunks cover 1..nextSeq-1 contiguously, in order. */
export const seqMonotonic = () =>
	log.every((chunk, index) => {
		const previous = log[index - 1];
		return chunk.lo <= chunk.seq && chunk.lo === (previous === undefined ? 1 : previous.seq + 1);
	}) && nextSeq === (log[log.length - 1]?.seq ?? 0) + 1;

export const itemsStayInsideTheirChunk = () =>
	log.every((chunk) =>
		[chunk.goal, chunk.decisions, chunk.facts, chunk.done, chunk.todo, chunk.forbidden, chunk.opaque].every((items) =>
			items.every(
				(item, index) =>
					item.seq >= chunk.lo && item.seq <= chunk.seq && (index === 0 || (items[index - 1]?.seq ?? 0) <= item.seq),
			),
		),
	);

/** Zero silent loss: every Fact, Forbidden and opaque body ever recorded is live or in the eviction ledger. */
export const noSilentLoss = () => {
	const facts = live((chunk) => chunk.facts);
	const forbidden = live((chunk) => chunk.forbidden);
	const opaque = live((chunk) => chunk.opaque);
	return (
		everFacts.every((text) => facts.includes(text) || ledgered("facts", text)) &&
		everForbidden.every((text) => forbidden.includes(text) || ledgered("forbidden", text)) &&
		everOpaque.every((text) => opaque.includes(text) || ledgered("opaque", text))
	);
};

/** Every eviction is visible: the head's tombstone count equals the ledger length, and only the head has one. */
export const tombstoneMatchesLedger = () =>
	log.reduce((count, chunk) => count + chunk.evicted, 0) === ledger.length &&
	log.slice(1).every((chunk) => chunk.evicted === 0);

/** Newer supersedes older: the readable decision is the newest one recorded, or it was evicted on the record. */
export const decisionNewestWins = () => {
	const resolved = decisionFor(log, "k");
	if (lastDecision === null) return resolved === undefined;
	if (resolved === undefined) return ledgered("decisions", `k=${lastDecision.value}`);
	return (resolved.decision ?? resolved.value ?? "") === lastDecision.value && resolved.seq === lastDecision.seq;
};

/** Done removes Todo: the id reads as its newest state, never as a stale one. */
export const doneRemovesTodo = () => {
	const work = resolveWork(log);
	const isTodo = work.todo.some((item) => item.id === "t1");
	const isDone = work.done.some((item) => item.id === "t1");
	if (lastWork === null) return !isTodo && !isDone;
	if (isTodo && isDone) return false;
	if (!isTodo && !isDone) return ledgered(lastWork.state, "t1");
	return lastWork.state === "todo" ? isTodo : isDone;
};

/** The opening-request anchor stays on the head chunk, byte-identical, through every rollup and eviction. */
export const anchorPreserved = () =>
	log.every((chunk, index) => chunk.anchor === (index === 0 ? ANCHOR : ""));

/** Replay is idempotent: enforcing an already-committed log changes nothing and evicts nothing. */
export const replayIdempotent = () => {
	const again = enforce(log, BUDGET, unitCost);
	return same(again.log, log) && again.evicted.length === 0;
};

/**
 * Prefix immutability. A compaction that is inside the bounds is a pure append: every earlier chunk is
 * byte-identical. One that had to enforce a bound may rewrite only a head rollup; the chunks after it are
 * byte-identical, and the head covers exactly the sequence numbers that were merged.
 *
 * @always
 */
export const prefixImmutable = (before: { log: Chunk[]; nextSeq: number }) => {
	if (nextSeq === before.nextSeq) return same(log, before.log);
	if (built === null) return false;
	const appended = [...before.log, built];
	const forced = appended.length > BUDGET.maxLive || totalCost(appended) > BUDGET.cap;
	if (!forced) return same(log, appended);
	const kept = log.length - 1;
	const head = log[0];
	const oldest = appended[0];
	const lastMerged = appended[appended.length - kept - 1];
	return (
		head !== undefined &&
		oldest !== undefined &&
		lastMerged !== undefined &&
		head.kind === "rollup" &&
		head.lo === oldest.lo &&
		head.seq === lastMerged.seq &&
		same(log.slice(1), appended.slice(appended.length - kept))
	);
};

/**
 * Forbidden is evicted only as the last resort: nothing else is left anywhere, and the cap is met exactly.
 *
 * @always
 */
export const forbiddenEvictedLast = (before: { ledger: string[] }) => {
	const evictedNow = ledger.slice(before.ledger.length);
	if (!evictedNow.some((line) => line.startsWith("forbidden:"))) return true;
	const head = log[0];
	if (head === undefined || log.length !== 1) return false;
	const others =
		head.goal.length + head.decisions.length + head.facts.length + head.done.length + head.todo.length + head.opaque.length;
	return others === 0 && (totalCost(log) === BUDGET.cap || head.forbidden.length === 0);
};

/** @always */
export const ledgerIsAppendOnly = (before: { ledger: string[] }) =>
	same(ledger.slice(0, before.ledger.length), before.ledger);
