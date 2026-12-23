/**
 * Control-plane model: when a compaction may start, how one model answer becomes a committed chunk, and
 * what a crash leaves behind.
 *
 * Context size is three levels of raw (unsummarized) context: IDLE_FLOOR stands for 200k tokens and
 * CEILING for the safe pre-overflow ceiling (window minus the effective reserve). Time is ticks since the
 * provider prompt cache was last touched; TTL ticks without a touch make it cold.
 *
 * Left out: slot contents and the budget cap (see chunk-log.tla.ts), transport retries inside one model
 * call (the stream watchdogs bound them), and branching.
 * Bounds: MAX_WORK provider requests (enough for two ceiling compactions), MAX_CRASHES crashes, MAX_PINGS
 * keepalive pings per idle period.
 */

type Reason = "none" | "ceiling" | "idle" | "manual";
type Kind = "none" | "model" | "plain" | "deterministic";
type Phase = "idle" | "summarizing" | "retrying" | "persisting" | "acking";

interface Committed {
	readonly seq: number;
	/** The last committed seq the chunk was prepared against. A chunk is valid only for base = seq - 1. */
	readonly base: number;
}

const IDLE_FLOOR = 2;
const CEILING = 3;
const TTL = 2;
const MAX_WORK = 6;
const MAX_CRASHES = 2;
const MAX_PINGS = 1;
const MAX_IDLE_FAILURES = 2;

// Durable: survives a crash. Raw context is durable because messages are persisted as they arrive.
let chunks: Committed[] = [];
let raw = 0;

// Provider side.
let cache: "warm" | "cold" = "cold";
let sinceTouch = TTL;

// Volatile: lost on a crash.
let phase: Phase = "idle";
let reason: Reason = "none";
/** Summarizer answers consumed by the running compaction. */
let answers = 0;
let candidate: Kind = "none";
let candidateBase = 0;
let turnActive = false;
let warm: "none" | "running" | "ready" = "none";
let warmBase = 0;

// Bounds that keep the search finite.
let work = 0;
let crashes = 0;
let pings = 0;
let idleFailures = 0;

const touchCache = () => {
	cache = "warm";
	sinceTouch = 0;
};

/** A prompt that arrives at the ceiling waits for the ceiling compaction (pre-prompt admission). */
export const beginTurn = () => {
	if (phase !== "idle" || turnActive || work >= MAX_WORK || raw >= CEILING) return;
	turnActive = true;
	pings = 0;
	idleFailures = 0;
	touchCache();
};

/** One provider request inside a turn. Admission refuses to send it at the ceiling. */
export const turnStep = () => {
	if (!turnActive || phase !== "idle" || raw >= CEILING || work >= MAX_WORK) return;
	raw += 1;
	work += 1;
	touchCache();
};

export const endTurn = () => {
	if (!turnActive || phase !== "idle") return;
	turnActive = false;
};

/** Idle time passes. After TTL ticks without a request or a keepalive ping the prompt cache is gone. */
export const tick = () => {
	if (turnActive || sinceTouch >= TTL) return;
	sinceTouch += 1;
	if (sinceTouch >= TTL) cache = "cold";
};

export const keepalivePing = () => {
	if (turnActive || phase !== "idle" || cache !== "warm" || sinceTouch === 0 || pings >= MAX_PINGS) return;
	pings += 1;
	sinceTouch = 0;
};

/** Background (speculative) chunk generation. It reads the context and changes nothing. */
export const startWarm = () => {
	if (phase !== "idle" || warm !== "none" || raw < IDLE_FLOOR) return;
	warm = "running";
	warmBase = chunks.length;
};

export const warmDone = () => {
	if (warm !== "running") return;
	warm = "ready";
};

const start = (why: Reason) => {
	reason = why;
	answers = 0;
	phase = "summarizing";
	if (warm !== "ready") return;
	// Warm-anchor check: a background chunk is usable only if no compaction committed since it was prepared.
	if (warmBase === chunks.length) {
		candidate = "model";
		candidateBase = warmBase;
		phase = "persisting";
	}
	warm = "none";
};

/**
 * Trigger (a): the context reached the safe pre-overflow ceiling. Evaluated before every request.
 *
 * @fair
 */
export const triggerCeiling = () => {
	if (phase !== "idle" || raw < CEILING) return;
	start("ceiling");
};

/**
 * Trigger (b): nobody is waiting, the prompt cache is already cold, and the context is at least 200k.
 * Best effort: a provider failure abandons it. At the ceiling the required trigger (a) owns the session.
 */
export const triggerIdle = () => {
	if (phase !== "idle" || turnActive || cache !== "cold" || raw < IDLE_FLOOR) return;
	if (raw >= CEILING || idleFailures >= MAX_IDLE_FAILURES) return;
	start("idle");
};

export const triggerManual = () => {
	if (phase !== "idle" || turnActive || raw < 1) return;
	start("manual");
};

/**
 * The summarizer answers. `malformed` is text that fails strict six-slot validation; `failed` is a provider
 * error, a timeout or an empty answer.
 *
 * @fair
 */
export const modelReply = (outcome: "valid" | "malformed" | "failed") => {
	if (phase !== "summarizing" && phase !== "retrying") return;
	answers += 1;
	candidateBase = chunks.length;
	if (outcome === "valid") {
		candidate = "model";
		phase = "persisting";
		return;
	}
	if (outcome === "malformed") {
		if (answers === 1) {
			phase = "retrying";
			return;
		}
		candidate = "plain";
		phase = "persisting";
		return;
	}
	if (reason === "idle") {
		idleFailures += 1;
		reason = "none";
		answers = 0;
		phase = "idle";
		return;
	}
	candidate = "deterministic";
	phase = "persisting";
};

/**
 * Commit: one appended session entry, accepted only if it was prepared against the current last chunk.
 *
 * @fair
 */
export const persist = () => {
	if (phase !== "persisting") return;
	if (candidateBase === chunks.length) {
		chunks = [...chunks, { seq: candidateBase + 1, base: candidateBase }];
		raw = 0;
	}
	phase = "acking";
};

/** @fair */
export const ack = () => {
	if (phase !== "acking") return;
	phase = "idle";
	reason = "none";
	answers = 0;
	candidate = "none";
	candidateBase = 0;
};

export const crash = () => {
	if (crashes >= MAX_CRASHES) return;
	crashes += 1;
	phase = "idle";
	reason = "none";
	answers = 0;
	candidate = "none";
	candidateBase = 0;
	turnActive = false;
	warm = "none";
	warmBase = 0;
};

/** Monotonic seq, no duplicate chunk for one range: chunk i has seq i+1 and was prepared against seq i. */
export const seqMonotonic = () => chunks.every((chunk, index) => chunk.seq === index + 1 && chunk.base === index);

/** Strict validation, one retry: a compaction consumes at most two summarizer answers. */
export const atMostTwoAnswers = () => answers <= 2 && (phase !== "retrying" || answers === 1);

/** The plain-text fallback is used only after the retry also failed validation. */
export const plainOnlyAfterRetry = () => candidate !== "plain" || answers === 2;

export const phaseHasReason = () => (phase === "idle") === (reason === "none");

/** No request is ever sent with the context above the ceiling. */
export const ceilingNeverExceeded = () => raw <= CEILING;

/**
 * Cache-aligned dual trigger. A compaction starts only (a) at the ceiling, (b) at idle with a cold cache
 * and at least 200k of context, or on an explicit manual request between turns. In particular a warm
 * cache is never thrown away below the ceiling by the idle trigger.
 *
 * @always
 */
export const triggerIsCacheSafe = (before: {
	phase: Phase;
	raw: number;
	cache: "warm" | "cold";
	turnActive: boolean;
}) => {
	if (before.phase !== "idle" || phase === "idle") return true;
	if (reason === "ceiling") return before.raw >= CEILING;
	if (reason === "idle") return before.cache === "cold" && !before.turnActive && before.raw >= IDLE_FLOOR;
	return reason === "manual" && !before.turnActive;
};

/**
 * During an active turn the raw context stays intact below the ceiling.
 *
 * @always
 */
export const activeTurnKeepsRawContext = (before: { chunks: Committed[]; turnActive: boolean; reason: Reason }) =>
	chunks.length === before.chunks.length || !before.turnActive || before.reason === "ceiling";

/**
 * Committed chunks are immutable and the log only grows, across crashes too.
 *
 * @always
 */
export const committedPrefixIsImmutable = (before: { chunks: Committed[] }) =>
	JSON.stringify(chunks.slice(0, before.chunks.length)) === JSON.stringify(before.chunks);

/**
 * Raw context is dropped only by a committed chunk: never by a malformed answer, a failure or a crash.
 *
 * @always
 */
export const rawDropsOnlyOnCommit = (before: { chunks: Committed[]; raw: number }) =>
	raw >= before.raw || chunks.length === before.chunks.length + 1;

const isSettled = () => phase === "idle";

/**
 * Liveness: a started compaction always settles, whatever the model answers.
 *
 * @leadsTo isSettled
 */
export const isCompacting = () => phase !== "idle";

const isBelowCeiling = () => raw < CEILING;

/**
 * Liveness: a session at the ceiling always gets back below it, so malformed output cannot stall it.
 *
 * @leadsTo isBelowCeiling
 */
export const isAtCeiling = () => raw >= CEILING;
