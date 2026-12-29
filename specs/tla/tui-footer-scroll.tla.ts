// Main-screen growth must never move the live area (editor, footer) into native
// scrollback. The insert-scroll fast path scrolls the terminal by lineCountDelta;
// that is only sound when the visible viewport top advances by the same amount.
// When the old frame is shorter than the screen (or its viewport top was kept
// after a shrink), the screen advances less and the old editor/footer rows scroll
// into history below the old footer.
type Height = 4 | 5 | 6
let height: Height = 5
let transcript: string[] = ["a"]
let edited = false
let prevLines: string[] = ["a", "E", "F"]
let screen: string[] = ["a", "E", "F", "", ""]
let scrollback: string[] = []
let prevViewportTop = 0
let hold = false

function labelFor(index: number): string {
  if (index === 0) return "a"
  if (index === 1) return "b"
  if (index === 2) return "c"
  if (index === 3) return "d"
  return "e"
}

function copyRows(rows: readonly string[]): string[] {
  const out: string[] = []
  for (const row of rows) out.push(row)
  return out
}

function frameOf(rows: readonly string[]): string[] {
  const out: string[] = []
  for (let index = 0; index < rows.length; index++) {
    if (edited && index === rows.length - 1) out.push(rows[index] + "*")
    else out.push(rows[index])
  }
  out.push("E")
  out.push("F")
  return out
}

function rowAt(rows: readonly string[], index: number): string {
  if (index < 0 || index >= rows.length) return ""
  return rows[index]
}

function fullRender(lines: readonly string[]) {
  scrollback = []
  const next: string[] = []
  if (lines.length <= height) {
    for (let index = 0; index < lines.length; index++) next.push(lines[index])
    for (let index = lines.length; index < height; index++) next.push("")
    prevViewportTop = 0
  } else {
    const top = lines.length - height
    for (let index = 0; index < top; index++) scrollback.push(lines[index])
    for (let index = top; index < lines.length; index++) next.push(lines[index])
    prevViewportTop = top
  }
  screen = next
  prevLines = copyRows(lines)
}

// Ordinary differential path: rows below the new frame end are cleared and the
// screen advances only as far as the new frame extends; rows that leave the top
// of a full screen are the new frame's own transcript rows.
function diffRender(lines: readonly string[]) {
  const next: string[] = []
  if (lines.length <= prevViewportTop + height) {
    for (let row = 0; row < height; row++) {
      const frameIndex = prevViewportTop + row
      if (frameIndex < lines.length) next.push(lines[frameIndex])
      else next.push("")
    }
    screen = next
  } else {
    const top = lines.length - height
    for (let index = prevViewportTop; index < top; index++) {
      const row = lines[index]
      if (row !== "") scrollback.push(row)
    }
    for (let index = top; index < lines.length; index++) next.push(lines[index])
    screen = next
    prevViewportTop = top
  }
  prevLines = copyRows(lines)
}

function growTo(nextTranscript: string[]) {
  const newLines = frameOf(nextTranscript)
  const lineCountDelta = newLines.length - prevLines.length
  if (lineCountDelta <= 0) return
  const maxViewportTop = newLines.length - height > 0 ? newLines.length - height : 0
  let viewportTop = prevViewportTop + lineCountDelta
  if (viewportTop > maxViewportTop) viewportTop = maxViewportTop
  let plan = true
  if (viewportTop <= prevViewportTop || lineCountDelta >= height) plan = false
  // The terminal scroll moves the region by lineCountDelta rows into history;
  // the viewport top must advance by the same amount.
  if (viewportTop - prevViewportTop !== lineCountDelta) plan = false
  const previousVisible: string[] = []
  const nextVisible: string[] = []
  for (let row = 0; row < height; row++) {
    previousVisible.push(rowAt(prevLines, prevViewportTop + row))
    nextVisible.push(rowAt(newLines, viewportTop + row))
  }
  const scrolledOut = viewportTop - prevViewportTop
  if (plan) {
    for (let row = 0; row < scrolledOut; row++) {
      if (previousVisible[row] !== rowAt(newLines, prevViewportTop + row)) plan = false
    }
  }
  let stableSuffixRows = 0
  if (plan) {
    let counting = true
    while (counting && stableSuffixRows < height) {
      if (previousVisible[height - stableSuffixRows - 1] === nextVisible[height - stableSuffixRows - 1]) {
        stableSuffixRows++
      } else {
        counting = false
      }
    }
    const regionHeight = height - stableSuffixRows
    if (regionHeight <= 0 || regionHeight < lineCountDelta) plan = false
    if (plan) {
      let mutated = 0
      for (let row = 0; row < regionHeight - lineCountDelta; row++) {
        if (previousVisible[row + lineCountDelta] !== nextVisible[row]) mutated++
      }
      if (mutated > 4) plan = false
    }
  }
  if (!plan) {
    diffRender(newLines)
    return
  }
  // Insert-scroll: the terminal scrolls the whole region up by lineCountDelta
  // rows, pushing the old top rows into history, then paints the new viewport.
  for (let row = 0; row < lineCountDelta; row++) {
    if (previousVisible[row] !== "") scrollback.push(previousVisible[row])
  }
  const nextScreen: string[] = []
  for (let row = 0; row < height; row++) nextScreen.push(nextVisible[row])
  screen = nextScreen
  prevViewportTop = viewportTop
  prevLines = copyRows(newLines)
}

export function queue() {
  if (transcript.length >= 5) return
  const next = copyRows(transcript)
  next.push(labelFor(transcript.length))
  transcript = next
  growTo(next)
}

export function queueBatch() {
  if (transcript.length + 3 > 5) return
  const next = copyRows(transcript)
  for (let added = 0; added < 3; added++) next.push(labelFor(transcript.length + added))
  transcript = next
  growTo(next)
}

export function detach() {
  if (transcript.length === 0) return
  const next: string[] = []
  for (let index = 0; index < transcript.length - 1; index++) next.push(transcript[index])
  transcript = next
  const lines = frameOf(next)
  if (lines.length <= prevViewportTop) {
    fullRender(lines)
    return
  }
  const nextScreen: string[] = []
  for (let row = 0; row < height; row++) {
    const frameIndex = prevViewportTop + row
    if (frameIndex < lines.length) nextScreen.push(lines[frameIndex])
    else nextScreen.push("")
  }
  screen = nextScreen
  prevLines = copyRows(lines)
}

export function update() {
  if (transcript.length === 0) return
  edited = !edited
  const lines = frameOf(transcript)
  const changed = transcript.length - 1
  const row = changed - prevViewportTop
  if (row >= 0 && row < height) {
    const next = copyRows(screen)
    next[row] = lines[changed]
    screen = next
  }
  prevLines = copyRows(lines)
}

export function resizeUp() {
  if (height >= 6) return
  height = (height + 1) as Height
  fullRender(frameOf(transcript))
}

export function resizeDown() {
  if (height <= 4) return
  height = (height - 1) as Height
  fullRender(frameOf(transcript))
}

export function scroll() {
  fullRender(frameOf(transcript))
}

export function holdOn() {
  hold = true
}

export function holdOff() {
  hold = false
}

// No live-area (editor/footer) row may enter scrollback.
// In the combined terminal buffer (scrollback + screen), every non-empty row
// after a footer must be blank: content never remains below the footer.
export const noContentBelowFooter = () => {
  const total = scrollback.length + screen.length
  let seenFooter = false
  for (let index = 0; index < total; index++) {
    const row = index < scrollback.length ? scrollback[index] : screen[index - scrollback.length]
    if (row === "F") seenFooter = true
    else if (seenFooter && row !== "") return false
  }
  return seenFooter
}

export const liveAreaStaysOnScreen = () => {
  for (const row of scrollback) {
    if (row === "E" || row === "F") return false
  }
  return true
}
