// senpi#10148: a stream rule ends one response and keeps its run. The verdict is late: the extension reads updates from a
// queue, so the provider can finish, start a tool call, or be answering the next input before the verdict arrives.
// Two responses at most, one queued input, one stop by a person. "first" is the response the verdict was made about.
type Response = "none" | "streaming" | "cut" | "stopped" | "completed" | "aborted"

let first: Response = "streaming"
let second: Response = "none"
let run: "active" | "over" = "active"
let queued = false
let everQueued = false
let deliveries = 0
let judged = false
let personStopped = false
// A tool call whose arguments are still arriving when the first response is judged.
let callOpen = false

// Observations.
let ranOpenCall = false
let cutAfterStop = false
let ranAfterStop = false

const current = () => (second !== "none" ? "second" : "first")

export function input() {
  if (everQueued || run === "over") return
  everQueued = true
  queued = true
}

export function callStarts() {
  if (first !== "streaming") return
  callOpen = true
}

// Agent.endResponse
function end() {
  if (second === "streaming") second = "cut"
  else if (first === "streaming") first = "cut"
}

// message_update reached the rule. The response it names may be over by now.
export function judge() {
  if (judged) return
  judged = true
  if (current() !== "first") return
  if (personStopped) return
  if (callOpen) return
  end()
}

// The loop read the cut: the partial becomes a completed reply. A stop that came meanwhile is the reason instead.
export function cutSettles() {
  if (first !== "cut") return
  if (personStopped) {
    first = "aborted"
    run = "over"
    return
  }
  if (callOpen) ranOpenCall = true
  if (personStopped) cutAfterStop = true
  first = "completed"
}

export function providerFinishes() {
  if (run === "over" || personStopped) return
  if (first === "streaming") {
    callOpen = false
    first = "completed"
  } else if (second === "streaming") second = "completed"
}

export function personStops() {
  if (run === "over" || personStopped) return
  personStopped = true
}

export function stopSettles() {
  if (!personStopped || run === "over") return
  if (first === "cut") return
  if (first === "streaming") first = "aborted"
  if (second === "streaming") second = "aborted"
  run = "over"
}

// After a completed reply the loop takes the queued input, or the run ends.
export function next() {
  if (run === "over" || first !== "completed" || second === "streaming") return
  if (personStopped) return
  if (queued) {
    if (personStopped) ranAfterStop = true
    queued = false
    deliveries++
    second = "streaming"
    return
  }
  run = "over"
}

export const onlyTheJudgedResponseIsCut = () => second !== "cut"
export const inputRunsOnce = () => deliveries <= 1 && (run !== "over" || personStopped || !queued)
export const noTruncatedCallRuns = () => !ranOpenCall
export const noReplyCompletesAfterTheStop = () => !cutAfterStop && !ranAfterStop
