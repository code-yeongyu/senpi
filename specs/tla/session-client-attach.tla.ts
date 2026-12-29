// SessionClient (#9993): a attaches in process; b attaches over a lossy link.
// The owner's log is 1..n. Only the question and settlement need event identities.
const MaxEvents = 4
const MaxDrops = 2
const SubscribeFirst = true
const FilterByMarker = true
const AtomicClaim = true
const ResyncOnReconnect = true
const DedupPrompt = true
const BroadcastSettle = true

let n = 0
let askAt = 0
let settleAt = 0
let qstate = "none"
let answersApplied = 0

// Events are positive, 0 is an ack, and a snapshot carries its cut as -(cut + 1).
// A subscribes exactly when live. Only B can buffer, disconnect or send a prompt.
let liveA = false
let chanA: number[] = []
let viewA: number[] = []
let connB = "off"
let subscribedB = false
let phaseB = "idle"
let cutAtB = 0
let chanB: number[] = []
let viewB: number[] = []
let bufferB: number[] = []
let everLiveB = false
let drops = 0

let dismissedA = false
let dismissedB = false
let ansSentA = 0
let ansSentB = 0
let ansFlightA = 0
let ansFlightB = 0
let claimedA = false
let claimedB = false
let promptB = "idle"
let cmdFlightB = 0
let promptSeenB = false
let promptAppliedB = 0

function appendEvent() {
  n++
  if (liveA) chanA.push(n)
  if (subscribedB) chanB.push(n)
}

export function emit() {
  const reserve = qstate === "none" ? 2 : qstate === "open" ? 1 : 0
  if (n + reserve >= MaxEvents) return
  appendEvent()
}

export function ask() {
  if (qstate !== "none" || n + 1 >= MaxEvents) return
  qstate = "open"
  askAt = n + 1
  appendEvent()
}

function settleNow() {
  qstate = "settled"
  if (BroadcastSettle) {
    settleAt = n + 1
    appendEvent()
  }
}

function prefix(marker: number) {
  const events: number[] = []
  for (let i = 1; i <= marker; i++) events.push(i)
  return events
}

export function attachLocalA() {
  if (liveA) return
  liveA = true
  viewA = prefix(n)
}

export function recvA() {
  if (!liveA || chanA.length === 0) return
  const [event, ...rest] = chanA
  chanA = rest
  viewA.push(event)
}

function dialogOpenA() {
  return liveA && viewA.includes(askAt) && !viewA.includes(settleAt) && !dismissedA
}

function dialogOpenB() {
  return connB === "live" && viewB.includes(askAt) && !viewB.includes(settleAt) && !dismissedB
}

export function answerA() {
  if (!dialogOpenA() || ansSentA >= 2) return
  ansSentA++
  ansFlightA++
  dismissedA = true
}

export function answerB() {
  if (!dialogOpenB() || ansSentB >= 2) return
  ansSentB++
  ansFlightB++
  dismissedB = true
}

function acceptIfOpen() {
  if (qstate !== "open") return
  answersApplied++
  settleNow()
}

export function hostAnswerA() {
  if (!AtomicClaim || ansFlightA === 0) return
  ansFlightA--
  acceptIfOpen()
}

export function hostAnswerB() {
  if (!AtomicClaim || ansFlightB === 0) return
  ansFlightB--
  acceptIfOpen()
}

// Without an atomic claim both paths can observe the same open question.
export function hostCheckA() {
  if (AtomicClaim || ansFlightA === 0 || claimedA) return
  ansFlightA--
  claimedA = qstate === "open"
}

export function hostCheckB() {
  if (AtomicClaim || ansFlightB === 0 || claimedB) return
  ansFlightB--
  claimedB = qstate === "open"
}

export function hostApplyA() {
  if (AtomicClaim || !claimedA) return
  claimedA = false
  answersApplied++
  if (qstate === "open") settleNow()
}

export function hostApplyB() {
  if (AtomicClaim || !claimedB) return
  claimedB = false
  answersApplied++
  if (qstate === "open") settleNow()
}

export function connectB() {
  if (connB !== "off") return
  if (everLiveB && !ResyncOnReconnect) {
    connB = "live"
    subscribedB = true
  } else {
    connB = "attaching"
    phaseB = "start"
  }
}

export function hostSubscribeB() {
  if (connB !== "attaching" || phaseB !== (SubscribeFirst ? "start" : "cut")) return
  subscribedB = true
  phaseB = SubscribeFirst ? "sub" : "both"
}

export function hostCutB() {
  if (connB !== "attaching" || phaseB !== (SubscribeFirst ? "sub" : "start")) return
  cutAtB = n
  phaseB = SubscribeFirst ? "both" : "cut"
}

export function hostSendSnapB() {
  if (connB !== "attaching" || phaseB !== "both") return
  chanB.push(-1 - cutAtB)
  phaseB = "sent"
}

export function recvB() {
  if (connB === "off" || chanB.length === 0) return
  const [message, ...rest] = chanB
  chanB = rest
  if (message > 0) {
    if (connB === "attaching") bufferB.push(message)
    else viewB.push(message)
  } else if (message === 0) {
    if (promptB === "sent" || promptB === "unknown") promptB = "acked"
  } else {
    const marker = -1 - message
    viewB = prefix(marker)
    for (const event of bufferB) {
      if (!FilterByMarker || event > marker) viewB.push(event)
    }
    bufferB = []
    connB = "live"
    phaseB = "idle"
    everLiveB = true
  }
}

// Lose owner-to-client messages only. Sent answers and commands can still arrive.
export function dropB() {
  if (connB === "off" || drops >= MaxDrops) return
  drops++
  connB = "off"
  subscribedB = false
  phaseB = "idle"
  chanB = []
  bufferB = []
  dismissedB = false
  if (promptB === "sent") promptB = "unknown"
}

export function sendPromptB() {
  if (connB !== "live" || (promptB !== "idle" && promptB !== "unknown")) return
  promptB = "sent"
  cmdFlightB++
}

export function hostPromptB() {
  if (cmdFlightB === 0) return
  cmdFlightB--
  if (!DedupPrompt || !promptSeenB) {
    promptSeenB = true
    promptAppliedB++
  }
  if (connB !== "off") chanB.push(0)
}

function contiguous(view: readonly number[]) {
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== i + 1) return false
  }
  return true
}

export const Contiguous = () => contiguous(viewA) && contiguous(viewB)
export const Converged = () =>
  (!liveA || chanA.length !== 0 || viewA.length === n) &&
  (connB !== "live" || chanB.length !== 0 || viewB.length === n)
export const AnsweredOnce = () => answersApplied <= 1
export const PromptOnce = () => promptAppliedB <= 1
export const NoGhostDialog = () =>
  qstate !== "settled" || ((chanA.length !== 0 || !dialogOpenA()) && (chanB.length !== 0 || !dialogOpenB()))
