// File A was closed. B now holds its durable ID. Three connections on one host
// resume A, join B or open an alias of B. Path resolution before the identity
// lock can finish in any order. Count physical opens across all connections.
// Steps are new (0), queued (1), locked (2), attaching (3), live (4), released (5).
type Client = "resume" | "join" | "alias"
let step = {resume: 0, join: 0, alias: 0}
let barriers = 0
let locked = "none"
let refsA = 0
let refsB = 1
let originalHeld = true
let queueOk = true
let down = {resume:false, join:false, alias:false}

function pending(n: number) {
  return n === 1 || n === 2 || n === 3 ? 1 : 0
}

function requests() {
  return pending(step.resume) + pending(step.join) + pending(step.alias)
}

export function accept(c: Client) {
  if (step[c] !== 0) return
  const position = barriers + 1
  barriers++
  step[c] = 1
  if (position !== requests()) queueOk = false
}

export function admitRetirement(c: Client) {
  if (step[c] !== 1 || locked !== "none") return
  locked = c
  step[c] = 2
}

function finish(c: Client, result: number) {
  step[c] = result
  barriers--
  locked = "none"
}

export function resolvePath(c: Client, failed: boolean) {
  if (step[c] !== 2) return
  const live = c === "resume" ? refsA : refsB
  // Existing same-file owner attaches, including the resolved alias.
  if (live === 0) {
    // Resolve and check the header against the other live holder after path lookup.
    const conflict = c === "resume" ? refsB > 0 : refsA > 0
    if (failed || conflict) {
      finish(c, 5)
      return
    }
  }
  if (c === "resume") refsA++
  else refsB++
  step[c] = 3
}

export function disconnect(c: Client) {
  if (down[c] || step[c] === 0 || step[c] === 5) return
  down[c] = true
  if (step[c] === 4) {
    if (c === "resume") refsA--
    else refsB--
    step[c] = 5
  }
}

export function reply(c: Client, rollback: boolean) {
  if (step[c] !== 3) return
  if (down[c] || rollback) {
    if (c === "resume") refsA--
    else refsB--
    finish(c, 5)
  } else finish(c, 4)
}

export function closeOriginal() {
  if (!originalHeld) return
  originalHeld = false
  refsB--
}

function held(n: number) {
  return n === 3 || n === 4 ? 1 : 0
}

export const oneLiveFile = () => refsA === 0 || refsB === 0
export const queueAcrossConnections = () => queueOk && barriers === requests()
export const noAttachmentLeak = () =>
  refsA === held(step.resume) && refsB === held(step.join) + held(step.alias) + (originalHeld ? 1 : 0)
export const noUnownedLock = () => barriers !== 0 || locked === "none"
