// senpi#9703: one message object, the session mirror's copy that shares its content, and the clone a context hook edits.
// Text is a version number; 0 is the token an idle release leaves in its place. A kept fact is the version it was read
// from. Each action is one uninterrupted step; a handler that edits runs between two of them.
type Phase = "streaming" | "ending" | "handlerRunning" | "committed"
const nothing = -1

let phase: Phase = "streaming"
let text = 1
let released = false
let known = nothing
let mirrorKnown = nothing
let cloneText = nothing
let cloneKnown = nothing
let cloneBusy = false
// The last total: which version it used, and which version the message held at that moment.
let used = nothing
let actual = nothing

const held = () => (released ? 0 : text)

/** A provider delta: message_update carries a new message object, so nothing is known about it. */
export function delta() {
  if (phase !== "streaming" || text >= 3) return
  text++
  known = nothing
}

export function messageEnd() {
  if (phase !== "streaming") return
  phase = "ending"
}

/** A message_end handler edits the message it was handed; the runner declares it when the handler settles. */
export function endHandlerEdits() {
  if (phase !== "ending" || text >= 4) return
  phase = "handlerRunning"
  text++
}

export function endHandlerSettles() {
  if (phase !== "handlerRunning") return
  phase = "ending"
  known = nothing
}

export function persist() {
  if (phase !== "ending") return
  phase = "committed"
}

/** releaseSettledSessionMemory: the content is replaced in the message and in the mirror's copy. */
export function bodyReleased() {
  if (phase !== "committed" || released) return
  released = true
  known = nothing
  mirrorKnown = nothing
}

/** materializeInPlace or hydrateFromMemory; a lost blob simply never takes this step. */
export function bodyReturned() {
  if (!released) return
  released = false
  known = nothing
  mirrorKnown = nothing
}

/** A resolved secret is rewritten in every message an event carries, and so in the content the mirror shares. */
export function secretScrubbed() {
  if (phase !== "committed" || released || text >= 5) return
  text++
  known = nothing
  mirrorKnown = nothing
}

export function hookDispatch() {
  if (phase !== "committed" || cloneBusy) return
  cloneText = held()
  cloneKnown = nothing
}

/** A handler that has not declared `mutatesMessages: false` edits its clone; the dispatcher declares it afterwards. */
export function hookEdits() {
  if (cloneText === nothing || cloneBusy || cloneText >= 6) return
  cloneBusy = true
  cloneText++
}

export function hookSettles() {
  if (!cloneBusy) return
  cloneBusy = false
  cloneKnown = nothing
}

export function totalOfMessage() {
  if (phase === "handlerRunning") return
  if (known === nothing) known = held()
  used = known
  actual = held()
}

/** The mirror's copy shares the message's container, so it is priced at the version the message holds now. */
export function totalOfMirror() {
  if (phase !== "committed") return
  if (mirrorKnown === nothing) mirrorKnown = held()
  used = mirrorKnown
  actual = held()
}

export function totalOfClone() {
  if (cloneText === nothing || cloneBusy) return
  if (cloneKnown === nothing) cloneKnown = cloneText
  used = cloneKnown
  actual = cloneText
}

export const totalUsesTheTextItPrices = () => used === actual
export const nothingKeptWhileReleased = () => !released || known === nothing || known === 0
