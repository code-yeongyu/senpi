// What one stop of a pipe-fallback session on Windows may answer about the programs its shell started, and whether they
// are really gone (senpi#9454, senpi#9474). The shell starts a child and the child a grandchild; both can outlive it.
//
// Owned: a supervisor puts itself into a kill-on-close job and only then starts the shell, so every program is born in
// the job. A stop ends the supervisor, and the job's last handle closes with it. Only when the supervisor survives both
// signals does such a stop answer with doubt, or say that the shell still runs.
//
// Unowned, when no supervisor can run: the programs have to be found in a process listing, which follows parent links.
// The stop reads the shell's start time, ends the shell, then lists and ends what it finds until a listing has nothing
// new. A program whose parent exited before any listing saw it cannot be attributed. When it is younger than the shell and
// runs in senpi's own Windows session, the stop leaves it alone and names it as doubt. That also names a program that has
// nothing to do with the shell (here `stranger`): an accepted false warning, because the only alternative is a false
// "ended". Only the job proves that everything is gone.
//
// The stop waits for the shell's exit and for the lookup together, first for its normal grace, then, only when the
// shell is still there, for its forced grace. A foreground command that reaches its timeout is stopped the same way
// (senpi#9691). Its answer is due after one grace; a stop that goes on after that answer is not followed here.
type Owner = "job" | "none"
type Identity = "recorded" | "unreadable"
type Outcome = "ok" | "failed"
type TaskkillOutcome = "ok" | "failed" | "notStarted"
type Stranger = "candidate" | "older" | "otherSession"

let owner = "undecided"
let supervisor = "none"
let shell = "none"
let child = "none"
let grandchild = "none"
// A program somebody else started, whose parent is gone as well.
let stranger = "none"
let strangerKind = "none"
let identity = "pending"
let stop = "none"
let lookup = "none"
let answer = "none"
// What the listings found. A known parent still leads to its children after it ended.
let childKnown = false
let grandchildKnown = false
let grandchildNamed = false
let strangerNamed = false
let strangerListed = false
// taskkill also fails when a program had already ended, so the next listing decides.
let taskkillFailed = false
// What happened, for the invariants only.
let cutOff = false
let shellEndedBefore = false
let gracesPassed = 0

export function openSession(kind: Owner) {
  if (owner !== "undecided") return
  owner = kind
  if (kind === "job") supervisor = "starting"
  else shell = "running"
}

export function supervisorStartsShell() {
  if (supervisor !== "starting") return
  supervisor = "owning"
  shell = "running"
}

// The job's last handle closes, and the system ends every member.
function closeJob() {
  supervisor = "gone"
  if (shell === "running") shell = "ended"
  if (child === "running") child = "ended"
  if (grandchild === "running") grandchild = "ended"
}

export function shellStartsChild() {
  if (shell !== "running" || child !== "none") return
  child = "running"
}

export function childStartsGrandchild() {
  if (child !== "running" || grandchild !== "none") return
  grandchild = "running"
}

export function childExitsByItself() {
  if (child !== "running") return
  child = "ended"
}

// A candidate is younger than the shell and runs in senpi's own Windows session.
export function strangerAppears(kind: Stranger) {
  if (stranger !== "none" || owner !== "none") return
  stranger = "running"
  strangerKind = kind
}

export function strangerExits() {
  if (stranger !== "running") return
  stranger = "ended"
}

export function shellExitsByItself() {
  if (shell !== "running") return
  shell = "ended"
}

function lookupFails() {
  lookup = "failed"
  shell = "ended"
}

// The shell ends before the listing, so it starts nothing the listing could miss.
function startListing() {
  shell = "ended"
  lookup = "listing"
}

function startLookup() {
  if (identity === "pending") lookup = "identity"
  else if (identity === "recorded") startListing()
  else lookupFails()
}

// Read while the shell's handle is open; after the shell ended, its process id could name another process.
export function identityAnswers(outcome: Identity) {
  if (owner !== "none" || identity !== "pending") return
  identity = shell === "running" ? outcome : "unreadable"
  if (lookup !== "identity" || stop === "done") return
  if (identity === "recorded") startListing()
  else lookupFails()
}

// An owned session keeps its job while anything runs, so a stop after the shell's own exit still ends the rest.
export function requestStop() {
  if (stop !== "none" || owner === "undecided") return
  if (owner === "job") {
    stop = "normal"
    return
  }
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
  if (owner === "none") startLookup()
}

// The supervisor ends because a stop ended it, or because nothing but itself is left in the job.
export function supervisorEnds() {
  if (supervisor !== "starting" && supervisor !== "owning") return
  const empty = supervisor === "owning" && shell === "ended" && child !== "running" && grandchild !== "running"
  if (stop === "none" && !empty) return
  closeJob()
}

export function reportOwned() {
  if (owner !== "job" || stop === "none" || stop === "done") return
  if (supervisor !== "gone") return
  answer = "ended"
  stop = "done"
}

export function listingAnswers(outcome: Outcome) {
  if (lookup !== "listing" || stop === "done") return
  if (outcome === "failed") {
    lookupFails()
    return
  }
  if (taskkillFailed && ((childKnown && child === "running") || (grandchildKnown && grandchild === "running"))) {
    lookupFails()
    return
  }
  taskkillFailed = false
  const linked = child === "running" || childKnown
  const orphaned = grandchild === "running" && !linked
  if (child === "running" || (grandchild === "running" && linked)) {
    childKnown = childKnown || child === "running"
    grandchildKnown = grandchild === "running" && linked
    lookup = "taskkill"
    return
  }
  // Nothing more can be attributed. What is left is named, never ended.
  grandchildNamed = orphaned
  strangerNamed = stranger === "running" && strangerKind === "candidate"
  lookup = grandchildNamed || strangerNamed ? "unattributed" : "ended"
}

// Only the programs the last listing named are ended; one of them may have started another since.
export function taskkillAnswers(outcome: TaskkillOutcome) {
  if (lookup !== "taskkill" || stop === "done") return
  if (outcome === "notStarted") {
    lookupFails()
    return
  }
  if (outcome === "failed") {
    taskkillFailed = true
    lookup = "listing"
    return
  }
  if (childKnown) child = "ended"
  if (grandchildKnown) grandchild = "ended"
  if (strangerListed) stranger = "killed"
  lookup = "listing"
}

export function reportLookup() {
  if (stop === "none" || stop === "done") return
  if (lookup !== "ended" && lookup !== "failed" && lookup !== "unattributed") return
  answer = lookup === "ended" ? "ended" : "mayStillRun"
  stop = "done"
}

function ownedGraceEnds() {
  if (supervisor === "gone") return
  gracesPassed++
  if (stop === "normal") {
    stop = "forced"
    return
  }
  if (stop === "timeout") answer = "stillStopping"
  else if (shell === "ended") {
    cutOff = true
    answer = "mayStillRun"
  } else answer = "stillRuns"
  stop = "done"
}

// Time runs out: a shell that is still there is ended by force, and only then does a second, shorter grace begin.
export function graceEnds() {
  if (stop === "none" || stop === "done") return
  if (owner === "job") {
    ownedGraceEnds()
    return
  }
  if (lookup === "ended" || lookup === "failed" || lookup === "unattributed") return
  gracesPassed++
  if (stop === "timeout" && shell === "running") {
    answer = "stillStopping"
    stop = "done"
    return
  }
  if (stop === "normal" && shell === "running") {
    stop = "forced"
    shell = "ended"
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

const somethingRuns = () => shell === "running" || child === "running" || grandchild === "running"

export const stoppedMeansGone = () => answer !== "ended" || !somethingRuns()
// The warning names a program of the shell that nobody can attribute any more, and no program that cannot be one.
export const unattributedIsNamed = () => lookup !== "unattributed" || grandchild !== "running" || grandchildNamed
export const onlyCandidatesAreNamed = () => !strangerNamed || strangerKind === "candidate"
export const knownFamilyIsNeverDoubted = () => !grandchildNamed || !childKnown
export const strangerIsNeverEnded = () => stranger !== "killed"
export const ownedStopDoubtsOnlyASurvivor = () => owner !== "job" || answer !== "mayStillRun" || gracesPassed === 2
export const failedLookupIsSaid = () =>
  (lookup !== "failed" && lookup !== "unattributed" && !cutOff) || answer !== "ended"
export const doubtHasAReason = () =>
  answer !== "mayStillRun" || lookup === "failed" || lookup === "unattributed" || cutOff || shellEndedBefore
export const forcedStopEndsShellAtOnce = () => owner === "job" || stop !== "forced" || shell === "ended"
export const answeredStopEndedShell = () => (answer !== "ended" && answer !== "mayStillRun") || shell !== "running"
export const answerComesWithinTheGraces = () => gracesPassed < 2 || answer !== "none"
