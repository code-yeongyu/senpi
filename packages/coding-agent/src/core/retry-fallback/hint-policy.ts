/**
 * Pure tier-policy and probe-schedule decisions for hint-aware 429 retry.
 * No timers, no I/O — all time values are injected by the caller.
 */

export type HintTier = "no-hint-fast-fallback" | "tier1-in-turn" | "tier2-fallback-probe-back" | "tier3-fallback-only";

export function classifyRateLimitedWait(
	hintMs: number | undefined,
	settings: { hintedWaitCapMs: number; probeBackMaxMs: number },
): HintTier {
	if (hintMs === undefined) return "no-hint-fast-fallback";
	if (hintMs <= settings.hintedWaitCapMs) return "tier1-in-turn";
	if (hintMs < settings.probeBackMaxMs) return "tier2-fallback-probe-back";
	return "tier3-fallback-only";
}

export function probeBackSchedule(hintMs: number, nowMs: number): { firstAtMs: number; deadlineMs: number } {
	return { firstAtMs: nowMs + Math.ceil(hintMs / 2), deadlineMs: nowMs + hintMs };
}

export type ProbePhase = "idle" | "half-used" | "done";

export interface InTurnState {
	probePhase: ProbePhase;
	hintDeadlineMs?: number;
	attempt: number;
	cumulativeHintedWaitMs: number;
}

export interface InTurnResult {
	delayMs: number;
	probePhase: "half-used" | "done";
	hintDeadlineMs?: number;
	cumulativeHintedWaitMs: number;
	demoteToProbeBack: boolean;
}

export function nextInTurnDelayMs(
	state: InTurnState,
	hintMs: number | undefined,
	baseDelayMs: number,
	hintedWaitCapMs: number,
	nowMs: number,
): InTurnResult {
	// Every same-model 429 wait is floored by the exponential schedule so repeated
	// short provider hints cannot pin the retry cadence at a few milliseconds and
	// hammer an already rate-limited model. Longer hints still win.
	const exponentialFloorMs = baseDelayMs * 2 ** (state.attempt - 1);

	// Phase: half-used -> consecutive 429 with deadline sleep
	if (state.probePhase === "half-used") {
		const deadlineMs = hintMs !== undefined ? nowMs + hintMs : (state.hintDeadlineMs ?? nowMs);
		const remaining = Math.max(0, deadlineMs - nowMs);
		const delayMs = Math.max(remaining, exponentialFloorMs);
		const newCumulative = state.cumulativeHintedWaitMs + delayMs;
		return {
			delayMs,
			probePhase: "done",
			hintDeadlineMs: deadlineMs,
			cumulativeHintedWaitMs: newCumulative,
			demoteToProbeBack: newCumulative > hintedWaitCapMs,
		};
	}

	// Phase: idle -> first hinted 429, probe at hint/2
	if (state.probePhase === "idle" && hintMs !== undefined) {
		const delay = Math.max(Math.ceil(hintMs / 2), exponentialFloorMs);
		const deadlineMs = nowMs + hintMs;
		const newCumulative = state.cumulativeHintedWaitMs + delay;
		return {
			delayMs: delay,
			probePhase: "half-used",
			hintDeadlineMs: deadlineMs,
			cumulativeHintedWaitMs: newCumulative,
			demoteToProbeBack: newCumulative > hintedWaitCapMs,
		};
	}

	// Phase: done (or idle without hint = non-429 / no-hint fallback) -> exponential,
	// raised further only by a hint longer than the floor
	const delay = Math.max(hintMs ?? 0, exponentialFloorMs);
	return {
		delayMs: delay,
		probePhase: "done",
		hintDeadlineMs: state.hintDeadlineMs,
		cumulativeHintedWaitMs: state.cumulativeHintedWaitMs,
		demoteToProbeBack: false,
	};
}

/**
 * The longest wait a server names that a turn sleeps through when no fallback model can take it (senpi#9495). Above it
 * the turn stops at once and names the time.
 */
export const NO_FALLBACK_WAIT_LIMIT_MS = 30 * 60_000;

export type DegradedRateLimitAction = { kind: "in-turn"; delayMs: number } | { kind: "fail"; hintMs: number };

/**
 * Policy for a 429-class failure when no fallback candidate is usable: the same model is asked again after the wait
 * the server named, floored by the exponential schedule, unless that wait is above `NO_FALLBACK_WAIT_LIMIT_MS`.
 */
export function degradeWithoutFallback(
	hintMs: number | undefined,
	attempt: number,
	baseDelayMs: number,
): DegradedRateLimitAction {
	if (hintMs !== undefined && hintMs > NO_FALLBACK_WAIT_LIMIT_MS) return { kind: "fail", hintMs };
	return { kind: "in-turn", delayMs: Math.max(hintMs ?? 0, baseDelayMs * 2 ** (attempt - 1)) };
}
