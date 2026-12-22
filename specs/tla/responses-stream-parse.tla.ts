// One Responses function-call slot receives append-only argument deltas and one authoritative
// terminal correction. Parsed state must track the accumulated prefix and terminal state must
// retain the authoritative raw payload before the slot is finalized.
type Phase = "idle" | "streaming" | "done";

let phase: Phase = "idle";
let raw = "";
let parsed = "";
let terminalRaw = "";
let parsedThrough = 0;

export function start() {
  if (phase !== "idle") return;
  raw = "";
  parsed = "";
  terminalRaw = "";
  parsedThrough = 0;
  phase = "streaming";
}

export function append() {
  if (phase !== "streaming") return;
  if (raw.length >= 2) return;
  raw += "x";
  parsed = raw;
  parsedThrough = raw.length;
}

export function terminalCorrection() {
  if (phase !== "streaming") return;
  terminalRaw = raw;
  parsed = terminalRaw;
  parsedThrough = terminalRaw.length;
  phase = "done";
}

export function reset() {
  if (phase !== "done") return;
  phase = "idle";
}

export const parsedMatchesPrefix = () => phase === "idle" || parsed === raw;
export const parseThroughIsBounded = () =>
  phase === "idle" || parsedThrough <= raw.length;
export const terminalRetainsAuthoritativePayload = () =>
  phase !== "done" || terminalRaw === raw;
export const doneStateIsFinal = () =>
  phase !== "done" || parsed === terminalRaw;
