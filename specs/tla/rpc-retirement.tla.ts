// Two successful retire_session calls on a closed transcript with no intervening reopen.
// Each reply must use the marker observed while holding the durable identity lock.
type Request = "a" | "b"
let marked = false
let phase = { a: 0, b: 0 }
let prior = { a: false, b: false }
let firstReplies = 0
let writes = 0

export function findTranscript(id: Request) {
  if (phase[id] !== 0) return
  phase[id] = 1
}

export function lockedRecord(id: Request) {
  if (phase[id] !== 1) return
  prior[id] = marked
  if (!marked) {
    marked = true
    writes++
  }
  phase[id] = 2
}

export function reply(id: Request) {
  if (phase[id] !== 2) return
  if (!prior[id]) firstReplies++
  phase[id] = 3
}

export const oneMarker = () => writes <= 1
export const uniqueFirst = () => firstReplies <= writes
export const oneWinner = () => phase.a !== 3 || phase.b !== 3 || firstReplies === 1
