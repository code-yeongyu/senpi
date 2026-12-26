// What one stop of a pipe-fallback session on Windows may answer about the programs its shell started (senpi#9454).
// The lookup is identity -> listing -> taskkill. The stop waits for the shell's exit and for the lookup together, first
// for its normal grace, then, only when the shell is still there, for its forced grace.
// A foreground command that reaches its timeout is stopped by the same lookup (senpi#9691). Its answer is due after one
// grace and never waits longer; a stop that goes on after that answer is not followed here.
type Identity = "recorded" | "unreadable"
type Listing = "read" | "failed"
type Taskkill = "started" | "failed"

let identity = "pending"
let shell = "running"
let program = "none"
let stop = "none"
let lookup = "none"
let answer = "none"
// What happened, for the invariants only.
let listingRead = false
let listedProgram = false
let handedOver = false
let cutOff = false
let shellEndedBefore = false
let gracesPassed = 0

// A normal stop ends the shell once the lookup is past its listing, or failed.
function lookupFails() {
  lookup = "failed"
  shell = "ended"
}

function startLookup() {
  listingRead = false
  listedProgram = false
  handedOver = false
  if (identity === "pending") lookup = "identity"
  else if (identity === "recorded") lookup = "listing"
  else lookupFails()
}

export function shellStartsProgram() {
  if (shell !== "running" || program !== "none") return
  program = "running"
}

export function shellExitsByItself() {
  if (shell !== "running") return
  shell = "ended"
}

// Read while the shell's handle is open; after the shell ended, its process id could name another process.
export function identityAnswers(outcome: Identity) {
  if (identity !== "pending") return
  identity = shell === "running" ? outcome : "unreadable"
  if (lookup !== "identity") return
  if (identity === "recorded") lookup = "listing"
  else lookupFails()
}

// Nothing is looked for once the shell has ended.
export function requestStop() {
  if (stop !== "none") return
  if (shell === "ended") {
    shellEndedBefore = true
    stop = "done"
    answer = "mayStillRun"
    return
  }
  stop = "normal"
  startLookup()
}

export function timeoutEnds() {
  if (stop !== "none" || shell !== "running") return
  stop = "timeout"
  startLookup()
}

export function listingAnswers(outcome: Listing) {
  if (lookup !== "listing" || stop === "done") return
  if (outcome === "failed") {
    lookupFails()
    return
  }
  listingRead = true
  listedProgram = program === "running"
  lookup = listedProgram ? "taskkill" : "ended"
  shell = "ended"
}

export function taskkillAnswers(outcome: Taskkill) {
  if (lookup !== "taskkill" || stop === "done") return
  if (outcome === "failed") {
    lookupFails()
    return
  }
  handedOver = true
  program = "ended"
  lookup = "ended"
}

export function reportLookup() {
  if (stop === "none" || stop === "done") return
  if (shell !== "ended") return
  if (lookup !== "ended" && lookup !== "failed") return
  answer = lookup === "ended" ? "ended" : "mayStillRun"
  stop = "done"
}

// Time runs out: a shell that is still there is ended by force, and only then does a second, shorter grace begin.
export function graceEnds() {
  if (stop === "none" || stop === "done") return
  if (lookup === "ended" || lookup === "failed") return
  gracesPassed++
  if (stop === "timeout" && shell === "running") {
    answer = "stillStopping"
    stop = "done"
    return
  }
  if (stop === "normal" && shell === "running") {
    stop = "forced"
    shell = "ended"
    startLookup()
    return
  }
  cutOff = true
  answer = "mayStillRun"
  stop = "done"
}

// Keeps an answered stop from counting as a deadlock, so the deadlock check finds only a stop without an answer.
export function answerIsRead() {
  if (answer === "none") return
  stop = "done"
}

export const failedLookupIsSaid = () => (lookup !== "failed" && !cutOff) || answer !== "ended"
export const endedMeansListedAndHandedOver = () =>
  answer !== "ended" || (listingRead && (!listedProgram || handedOver))
export const doubtHasAReason = () => answer !== "mayStillRun" || lookup === "failed" || cutOff || shellEndedBefore
export const forcedStopEndsShellAtOnce = () => stop !== "forced" || shell === "ended"
export const answeredStopEndedShell = () => answer === "none" || answer === "stillStopping" || shell === "ended"
export const answerComesWithinTheGraces = () => gracesPassed < 2 || answer !== "none"
