// One attached session, two human-separated idle stretches, and late callbacks.
// Cost is modeled in abstract reservation units. In production the reservation
// prices a cold request and remains charged when the response is unknown.
const K = 3
const WARM_RESERVE = 2
const SUMMARY_RESERVE = 4
const IDLE_CAP = 8
const SESSION_CAP = 12
type Admission = "large" | "small" | "ineligible"
type WarmMatch = "hit" | "miss" | "error"
type Job = 1 | 2
type Round = 1 | 2
type Slot = 1 | 2 | 3

let phase = "opening"
let round = 1
let large = false
let revision = 0
let accepted = 2
let journalThrough = 2
let rawThrough = 2
let summarizedThrough = 0
let pendingUser = false
let turnRawThrough = 0
let turnSummaryThrough = 0
let turnExpectedRawThrough = 0
let turnExpectedSummaryThrough = 0
let warmIssued = 0
let idleSpend = 0
let sessionSpend = 0
let job = 0
let jobSerial = 0
let snapshotRevision = -1
let snapshotRawThrough = 0
let snapshotCut = 0
let lastCommitRevision = -1
let lastCommittedSnapshot = -1
let swapsThisRound = 0
let commitCount = 0
let notices = 0

function cancelJob() {
	job = 0
	snapshotRevision = -1
}

export function openIdle(admission: Admission) {
	if (phase !== "opening") return
	large = admission === "large"
	phase = admission === "ineligible" ? "exhausted" : "waitWarm"
}

function finishWarm(outcome: WarmMatch) {
	if (outcome !== "hit") {
		phase = "exhausted"
		return
	}
	idleSpend--
	sessionSpend--
	if (warmIssued < K) {
		phase = "waitWarm"
		return
	}
	if (!large || idleSpend + SUMMARY_RESERVE > IDLE_CAP || sessionSpend + SUMMARY_RESERVE > SESSION_CAP) {
		phase = "exhausted"
		return
	}
	idleSpend += SUMMARY_RESERVE
	sessionSpend += SUMMARY_RESERVE
	jobSerial++
	job = jobSerial
	snapshotRevision = revision
	snapshotRawThrough = rawThrough
	snapshotCut = accepted - 1
	phase = "generating"
}

// The fairness obligation covers request timeouts and the typing grace expiry.
/** @fair */
export function deadline() {
	if (phase === "waitWarm") {
		if (idleSpend + WARM_RESERVE > IDLE_CAP || sessionSpend + WARM_RESERVE > SESSION_CAP) {
			phase = "exhausted"
			return
		}
		warmIssued++
		idleSpend += WARM_RESERVE
		sessionSpend += WARM_RESERVE
		phase = "warming"
		return
	}
	if (phase === "warming" || phase === "generating") {
		cancelJob()
		phase = "exhausted"
		return
	}
	if (phase !== "ready") return
	if (revision !== snapshotRevision) {
		cancelJob()
		phase = "exhausted"
		return
	}
	lastCommitRevision = revision
	lastCommittedSnapshot = snapshotRevision
	summarizedThrough = snapshotCut
	rawThrough = snapshotRawThrough
	revision++
	commitCount++
	swapsThisRound++
	notices++
	cancelJob()
	phase = "compacted"
}

export function resolveWarm(callbackRound: Round, callbackSlot: Slot, outcome: WarmMatch) {
	if (phase !== "warming" || callbackRound !== round || callbackSlot !== warmIssued) return
	finishWarm(outcome)
}

export function summarySucceeded(callbackJob: Job) {
	if (phase === "generating" && callbackJob === job) phase = "ready"
}

export function summaryFailed(callbackJob: Job) {
	if (phase !== "generating" || callbackJob !== job) return
	cancelJob()
	phase = "exhausted"
}

// A queued commit must pass CAS even when dispatch of the admitted input has
// not started. Dispatch and a valid commit each preserve its context projection.
export function acceptUser() {
	if (phase === "opening" || phase === "closed" || phase === "resumed" || pendingUser) return
	accepted++
	journalThrough++
	rawThrough = accepted
	revision++
	pendingUser = true
	turnExpectedRawThrough = accepted
	turnExpectedSummaryThrough = summarizedThrough
	if (phase === "ready") return
	cancelJob()
	phase = "resumed"
}

export function dispatchUser() {
	if (!pendingUser) return
	turnRawThrough = rawThrough
	turnSummaryThrough = summarizedThrough
	pendingUser = false
	cancelJob()
	phase = "resumed"
}

export function reviseContext() {
	if (phase === "ready" && !pendingUser && revision === snapshotRevision) revision++
}

export function typeOrStop() {
	if (phase !== "waitWarm" && phase !== "warming" && phase !== "generating" && phase !== "ready") return
	revision++
	cancelJob()
	phase = "exhausted"
}

export function close() {
	if (pendingUser || phase === "closed" || phase === "opening") return
	revision++
	cancelJob()
	phase = "closed"
}

export function nextIdleStretch() {
	if (phase !== "resumed" || pendingUser || round !== 1) return
	round++
	revision++
	large = false
	warmIssued = 0
	idleSpend = 0
	swapsThisRound = 0
	phase = "opening"
}

export const NoLostUserMessages = () =>
	journalThrough === accepted && rawThrough === accepted && summarizedThrough < rawThrough &&
	(turnRawThrough === 0 || pendingUser || turnRawThrough === turnExpectedRawThrough)

export const NextTurnUsesCommittedContext = () =>
	turnRawThrough === 0 || pendingUser || turnSummaryThrough === turnExpectedSummaryThrough

export const WarmupBound = () => warmIssued <= K
export const NoStaleSwap = () => lastCommitRevision === lastCommittedSnapshot
export const SingleNotifyPerSwap = () => notices === commitCount && swapsThisRound <= 1
export const ReservedSpendBound = () => idleSpend <= IDLE_CAP && sessionSpend <= SESSION_CAP
export const SummaryOnlyAfterThreeHits = () => job === 0 || (large && warmIssued === K)
export const CancelledJobCannotCommit = () => job === 0 || phase === "generating" || phase === "ready"

/** @always */
export function QuiescentDoesNotSpend(previous: {phase: string; round: number; sessionSpend: number}) {
	if (previous.round === round && idleSettledPhase(previous.phase)) return previous.sessionSpend === sessionSpend
	return true
}

function idleSettledPhase(value: string) {
	return value === "exhausted" || value === "compacted" || value === "closed" || value === "resumed"
}

function idleSettled() {
	return idleSettledPhase(phase)
}

/** @leadsTo idleSettled */
export function BoundedIdleCost() {
	return phase === "waitWarm" || phase === "warming" || phase === "generating" || phase === "ready"
}

export function quiesce() {
	if (idleSettled()) process.exit()
}
