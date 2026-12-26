// #9209: one append-only assistant head, before either terminal renderer.
// At most four visible graphemes. A tick represents one whole unit of pacing credit.
type Lead = "plain" | "space" | "hiddenThought" | "visibleThought"
let lead: Lead = "plain"
let phase = "idle"
let buffer = "unset"
let held = 0
let total = 0
let paced = 0
let shown = 0
let previous = 0
let timer = false

function paint() {
  previous = shown
  const first = lead === "space" ? 2 : 1
  const preview = lead !== "visibleThought" && total >= first ? first : 0
  shown = paced < preview ? preview : paced
  timer = paced < total
}

function target(observedGrowth: number) {
  if (observedGrowth > 0 && buffer === "unset") {
    buffer = "waiting"
    held = paced
  }
  paint()
}

export function begin(first: Lead, text: 0 | 2) {
  if (phase !== "idle") return
  phase = "streaming"
  lead = first
  total = first === "space" || first === "visibleThought" ? text + 1 : text
  target(total)
}

function syncTrailingText() {
  if (phase !== "streaming") shown = total
}

export function append(units: 1 | 2, shared: boolean) {
  if (phase !== "streaming" || total + units > 4) return
  total += units
  // Two heads sharing the provider's live array both count the new content.
  target(shared ? 0 : units)
  syncTrailingText()
}

export function elapsed() {
  if (buffer !== "waiting" || phase !== "streaming") return
  buffer = "ready"
}

export function tick() {
  if (!timer || buffer === "waiting") return
  paced++
  paint()
}

export function flush(boundary: "tool" | "smoothOff" | "end") {
  if (phase !== "streaming") return
  phase = boundary
  timer = false
  if (boundary === "end") syncTrailingText()
  else shown = total
}

export function stop() {
  if (phase === "idle") return
  phase = "idle"
  buffer = "unset"
  held = 0
  timer = false
  paced = 0
  total = 0
  previous = 0
  shown = 0
}

export const firstAnswer = () =>
  phase !== "streaming" || lead === "visibleThought" ||
  (lead === "space" ? total <= 1 || shown >= 2 : total === 0 || shown >= 1)
export const boundedPreview = () =>
  phase !== "streaming" || shown === paced || (lead !== "visibleThought" && shown === (lead === "space" ? 2 : 1))
export const monotone = () => previous <= shown && paced <= shown && shown <= total
export const reserveHeld = () => buffer !== "waiting" || paced === held
export const timerTracksBacklog = () => timer === (phase === "streaming" && paced < total)
export const completeAtBoundary = () => phase === "streaming" || shown === total
export const freshStart = () => phase !== "idle" || (buffer === "unset" && paced === 0)
