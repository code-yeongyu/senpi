// One `todo` call resolved against a list of up to three tasks: A and B in phase P1, C a new-task slot.
// legacy() is senpi origin/main (prepareTodoArguments -> schema validation -> normalizeTodoParams ->
// resolveTaskOrError); next() is the read -> interpret -> apply resolver of senpi#9354. A call runs on
// a chosen list state, then one more call may run from the state it produced.
type Status = "none" | "pending" | "in_progress" | "completed" | "abandoned"
type Setup = "fresh" | "open" | "closed" | "mixed"
type Shape =
  | "view" | "emptyCall" | "doneA" | "donePhase" | "doneBare" | "dropBare" | "doneATaskPhase"
  | "doneItems" | "doneTaskArray" | "doneItemsMulti" | "doneMultiBad" | "doneUnknown" | "doneNear"
  | "startA" | "startCompleted" | "startTwo" | "startTaskPhase" | "rmA" | "rmItems" | "rmBare" | "rmBlankPad"
  | "rmNear" | "rmNearPhase" | "rmSingleBlank"
  | "appendNew" | "appendNoPhase" | "appendExisting" | "appendTask" | "appendPhased"
  | "initList" | "initListStray" | "initFlatStray" | "initEmptyPad" | "initTask" | "initTaskless" | "initClear"
  | "oplessNew" | "oplessExisting" | "oplessPhase" | "decodedList" | "nearAmbiguous"
type Follow = "doneBare" | "doneA" | "startA" | "startCompleted" | "appendExisting"
type Recovery = "view" | "doneA" | "startA" | "appendC" | "missing"

let phase: "start" | "setup" | "called" | "again" = "start"
let a: Status = "none"
let b: Status = "none"
let c: Status = "none"
let oa: Status = "none"
let ob: Status = "none"
let oc: Status = "none"
let wasRan = false
let wasA: Status = "none"
let wasB: Status = "none"
let wasC: Status = "none"
let ran = false
let refused = false
let guessed = false
let noted = false
let inferred = false
let explicitInit = false
let explicitStart = false
let explicitRm = false
let carriedA = false
let carriedB = false
let carriedC = false
let namedA = false
let namedB = false
let namedC = false
let recovery: Recovery = "view"
let last: Shape = "view"

function legacyPromote() {
  if (wasA === "in_progress" || wasB === "in_progress" || wasC === "in_progress") return
  if (wasA === "pending") wasA = "in_progress"
  else if (wasB === "pending") wasB = "in_progress"
  else if (wasC === "pending") wasC = "in_progress"
}

function nextPromote() {
  if (a === "in_progress" || b === "in_progress" || c === "in_progress") return
  if (a === "pending") a = "in_progress"
  else if (b === "pending") b = "in_progress"
  else if (c === "pending") c = "in_progress"
}

function legacy(shape: Shape) {
  wasRan = true
  wasA = a; wasB = b; wasC = c
  if (shape === "emptyCall" || shape === "doneMultiBad" || shape === "doneUnknown" || shape === "doneNear" || shape === "nearAmbiguous") wasRan = false
  else if (shape === "doneA" || shape === "doneATaskPhase") {
    if (a === "none") wasRan = false
    else { wasA = "completed"; legacyPromote() }
  } else if (shape === "doneBare") {
    if (wasA !== "none") wasA = "completed"
    if (wasB !== "none") wasB = "completed"
    if (wasC !== "none") wasC = "completed"
  } else if (shape === "dropBare") {
    if (wasA !== "none") wasA = "abandoned"
    if (wasB !== "none") wasB = "abandoned"
    if (wasC !== "none") wasC = "abandoned"
  } else if (shape === "donePhase") {
    if (wasA !== "none") wasA = "completed"
    if (wasB !== "none") wasB = "completed"
    if (wasC !== "none") wasC = "completed"
    legacyPromote()
  } else if (shape === "doneItems" || shape === "doneTaskArray" || shape === "doneItemsMulti" || shape === "startTwo" || shape === "rmItems" || shape === "appendTask" || shape === "appendPhased" || shape === "initListStray" || shape === "initFlatStray" || shape === "initEmptyPad" || shape === "initTask" || shape === "initTaskless") wasRan = false
  else if (shape === "startA" || shape === "startCompleted") {
    if (a === "none") wasRan = false
    else {
      if (wasA === "in_progress") wasA = "pending"
      if (wasB === "in_progress") wasB = "pending"
      if (wasC === "in_progress") wasC = "pending"
      wasA = "in_progress"
    }
  } else if (shape === "rmA") {
    if (a === "none") wasRan = false
    else { wasA = "none"; legacyPromote() }
  } else if (shape === "rmBare" || shape === "rmBlankPad" || shape === "initClear") {
    wasA = "none"; wasB = "none"; wasC = "none"
  } else if (shape === "rmNear" || shape === "rmNearPhase" || shape === "rmSingleBlank" || shape === "startTaskPhase") wasRan = false
  else if (shape === "appendNew" || shape === "appendNoPhase" || shape === "oplessPhase") {
    if (c !== "none") wasRan = false
    else { wasC = "pending"; legacyPromote() }
  } else if (shape === "appendExisting") {
    if (a !== "none") wasRan = false
    else { wasA = "pending"; legacyPromote() }
  } else if (shape === "initList") {
    wasA = "pending"; wasB = "pending"; wasC = "none"; legacyPromote()
  } else if (shape === "decodedList" || shape === "oplessExisting") {
    // op-less items on an empty list is inferred init today; on a populated list it is refused.
    if (shape === "oplessExisting" && (a !== "none" || b !== "none" || c !== "none")) wasRan = false
    else { wasA = "pending"; wasB = "none"; wasC = "none"; legacyPromote() }
  } else if (shape === "oplessNew") {
    if (a !== "none" || b !== "none" || c !== "none") wasRan = false
    else { wasC = "pending"; wasA = "none"; wasB = "none"; legacyPromote() }
  }
}

function refuse(why: Recovery) {
  refused = true
  ran = false
  guessed = false
  noted = false
  inferred = false
  recovery = why
}

function next(shape: Shape) {
  ran = true
  refused = false
  guessed = false
  noted = false
  inferred = false
  explicitInit = false
  explicitStart = false
  explicitRm = false
  carriedA = false; carriedB = false; carriedC = false
  namedA = false; namedB = false; namedC = false
  recovery = "view"
  a = oa; b = ob; c = oc
  if (shape === "view") {
  } else if (shape === "emptyCall") {
    inferred = true; guessed = true; noted = true
  } else if (shape === "doneA") {
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }
  } else if (shape === "doneATaskPhase") {
    inferred = true; guessed = true; noted = true
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }
  } else if (shape === "doneItems") {
    inferred = true; guessed = true; noted = true
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }
  } else if (shape === "doneTaskArray") {
    // task: string[] is an advertised canonical form (senpi#9355), so it carries no guess note.
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "completed"; nextPromote() }
  } else if (shape === "doneNear") {
    inferred = true; guessed = true; noted = true
    if (oa === "none") refuse("view")
    else { namedA = true; a = "completed"; nextPromote() }
  } else if (shape === "doneItemsMulti") {
    inferred = true; guessed = true; noted = true
    if (oa === "none" || ob === "none") refuse("view")
    else { namedA = true; namedB = true; carriedA = true; carriedB = true; a = "completed"; b = "completed"; nextPromote() }
  } else if (shape === "doneMultiBad") {
    if (oa !== "none") refuse("doneA")
    else refuse("view")
  } else if (shape === "doneUnknown" || shape === "nearAmbiguous") {
    refuse("view")
  } else if (shape === "donePhase") {
    if (oa !== "none") a = "completed"
    if (ob !== "none") b = "completed"
    if (oc !== "none") c = "completed"
    nextPromote()
  } else if (shape === "doneBare" || shape === "dropBare") {
    // The one named default: the current task (in progress, else first pending).
    inferred = true
    if (oa === "in_progress") { namedA = true; a = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else if (ob === "in_progress") { namedB = true; b = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else if (oc === "in_progress") { namedC = true; c = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else if (oa === "pending") { namedA = true; a = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else if (ob === "pending") { namedB = true; b = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else if (oc === "pending") { namedC = true; c = shape === "doneBare" ? "completed" : "abandoned"; nextPromote() }
    else refuse("view")
  } else if (shape === "startA" || shape === "startCompleted") {
    if (oa === "none") refuse("view")
    else {
      explicitStart = true; namedA = true; carriedA = true
      if (b === "in_progress") b = "pending"
      if (c === "in_progress") c = "pending"
      a = "in_progress"
    }
  } else if (shape === "startTaskPhase") {
    // start with the task and a redundant phase: the phase is ignored with a note.
    inferred = true; guessed = true; noted = true
    if (oa === "none") refuse("view")
    else {
      explicitStart = true; namedA = true; carriedA = true
      if (b === "in_progress") b = "pending"
      if (c === "in_progress") c = "pending"
      a = "in_progress"
    }
  } else if (shape === "startTwo") {
    refuse("view")
  } else if (shape === "rmA") {
    explicitRm = true
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "none"; nextPromote() }
  } else if (shape === "rmItems") {
    inferred = true; guessed = true; noted = true; explicitRm = true
    if (oa === "none") refuse("view")
    else { namedA = true; carriedA = true; a = "none"; nextPromote() }
  } else if (shape === "rmBare" || shape === "rmBlankPad") {
    explicitRm = true; a = "none"; b = "none"; c = "none"
  } else if (shape === "rmNear") {
    refuse("view")
  } else if (shape === "rmNearPhase") {
    // rm naming phase P1 with a typo: near-matching never applies to rm.
    refuse("view")
  } else if (shape === "rmSingleBlank") {
    // rm with only a blank task (or only a blank phase): a missed target, never a bulk clear.
    refuse("view")
  } else if (shape === "appendNew") {
    if (oc !== "none") refuse("view")
    else { namedC = true; carriedC = true; c = "pending"; nextPromote() }
  } else if (shape === "appendNoPhase") {
    inferred = true
    if (oc !== "none") refuse("view")
    else { namedC = true; carriedC = true; c = "pending"; nextPromote() }
  } else if (shape === "appendExisting") {
    carriedA = true; namedA = true
    if (oa === "none") { a = "pending"; nextPromote() }
  } else if (shape === "appendTask" || shape === "appendPhased") {
    inferred = true; guessed = true; noted = true
    if (oc !== "none") refuse("view")
    else { namedC = true; carriedC = true; c = "pending"; nextPromote() }
  } else if (shape === "initList") {
    explicitInit = true; a = "pending"; b = "pending"; c = "none"; nextPromote()
  } else if (shape === "initListStray") {
    explicitInit = true; inferred = true; guessed = true; noted = true
    a = "pending"; b = "pending"; c = "none"; nextPromote()
  } else if (shape === "initFlatStray" || shape === "initEmptyPad" || shape === "initTaskless" || shape === "decodedList") {
    explicitInit = true; inferred = true; guessed = true; noted = true
    namedA = true; carriedA = true; a = "pending"; b = "none"; c = "none"; nextPromote()
  } else if (shape === "initTask") {
    if (oa === "pending" || ob === "pending" || oc === "pending" || oa === "in_progress" || ob === "in_progress" || oc === "in_progress") refuse("appendC")
    else {
      explicitInit = true; inferred = true; guessed = true; noted = true
      namedC = true; carriedC = true; a = "none"; b = "none"; c = "pending"; nextPromote()
    }
  } else if (shape === "initClear") {
    explicitInit = true; a = "none"; b = "none"; c = "none"
  } else if (shape === "oplessNew" || shape === "oplessPhase") {
    inferred = true; guessed = true; noted = true; namedC = true; carriedC = true
    if (oc !== "none") refuse("view")
    else { c = "pending"; nextPromote() }
  } else if (shape === "oplessExisting") {
    inferred = true; guessed = true; noted = true
    if (oa !== "none") refuse("doneA")
    else { namedA = true; carriedA = true; a = "pending"; nextPromote() }
  }
}

export function setup(s: Setup) {
  if (phase !== "start") return
  if (s === "open") { a = "in_progress"; b = "pending" }
  else if (s === "closed") { a = "completed"; b = "abandoned" }
  else if (s === "mixed") { a = "completed"; b = "in_progress" }
  phase = "setup"
}

export function call(shape: Shape) {
  if (phase !== "setup") return
  oa = a; ob = b; oc = c
  legacy(shape)
  next(shape)
  last = shape
  phase = "called"
}

export function again(shape: Follow) {
  if (phase !== "called") return
  oa = a; ob = b; oc = c
  legacy(shape)
  next(shape)
  last = shape
  phase = "again"
}

function terminalChange(before: Status, after: Status) {
  if (before === after) return false
  if (before === "pending" && after === "in_progress") return false
  if (before === "in_progress" && after === "pending") return false
  return true
}

function removalAllowed(before: Status, after: Status, carried: boolean) {
  return before === "none" || after !== "none" || (explicitRm && carried)
}

function recoveryRuns() {
  if (recovery === "view") return true
  if (recovery === "doneA" || recovery === "startA") return a !== "none"
  if (recovery === "appendC") return true
  return false
}

function reopened(before: Status, after: Status) {
  return before === "completed" && (after === "pending" || after === "in_progress")
}

function inProgressCount() {
  return (a === "in_progress" ? 1 : 0) + (b === "in_progress" ? 1 : 0) + (c === "in_progress" ? 1 : 0)
}

// 1. A call that runs today keeps its effect, except bare done/drop and append of existing items.
export const workingCallsUnchanged = () =>
  phase !== "called" && phase !== "again" || !wasRan ||
  last === "doneBare" || last === "dropBare" || last === "appendExisting" ||
  (ran && a === wasA && b === wasB && c === wasC)
// 2. An inferred reading changes only the tasks it names (the current task for bare done/drop),
// ignoring the auto-advance of the in-progress pointer.
export const guessChangesOnlyNamed = () =>
  phase !== "called" && phase !== "again" || !inferred || explicitInit || !ran ||
  ((!terminalChange(oa, a) || namedA) && (!terminalChange(ob, b) || namedB) && (!terminalChange(oc, c) || namedC))
// 3. An inferred reading never removes a task the call did not name exactly, nor replaces a list,
// except an explicit init (the listed init-with-task reading included).
export const guessNeverRemovesOrReplaces = () =>
  phase !== "called" && phase !== "again" || !ran || !(guessed || inferred) || explicitInit ||
  (removalAllowed(oa, a, carriedA) && removalAllowed(ob, b, carriedB) && removalAllowed(oc, c, carriedC))
// 4. A refusal changes nothing; a multi-target call applies to every named task or none.
export const refusalsChangeNothing = () =>
  phase !== "called" && phase !== "again" || !refused || (a === oa && b === ob && c === oc)
export const multiTargetAllOrNothing = () =>
  phase !== "called" && phase !== "again" ||
  ((last !== "doneMultiBad" || refused) && (last !== "doneItemsMulti" || refused || (a === "completed" && b === "completed")))
// 5. A note is present exactly when something was guessed.
export const noteIffGuessed = () => (phase !== "called" && phase !== "again") || noted === guessed
// 6. Every refusal carries at least one call that runs in the current state.
export const everyRefusalCarriesRunnableCall = () =>
  phase !== "called" && phase !== "again" || !refused || recoveryRuns()
// 7. At most one task is in progress, and a completed task is never reopened by a guess or auto-advance
// (an explicit exact start on that task, or a replacing init, keeps today's effect).
export const singleInProgress = () => phase !== "called" && phase !== "again" || inProgressCount() <= 1
export const completedNeverReopened = () =>
  phase !== "called" && phase !== "again" || explicitStart || explicitInit ||
  (!reopened(oa, a) && !reopened(ob, b) && !reopened(oc, c))
