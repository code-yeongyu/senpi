// #9247: five original units, sorted non-overlapping lexer spans. Follow one
// arbitrary source unit through all replacements. Preparation is synchronous:
// the graph can reuse the joined source only after the final suffix is added.
type Offset = 0 | 1 | 2 | 3 | 4
let tracked = -1
let expected = -1
let observed = -1
let cursor = 0
let lastEnd = 0
let length = 0
let copied = 0
let removed = 0
let published = false

export function begin(unit: Offset) {
  if (tracked !== -1) return
  tracked = unit
  expected = unit
}

function copyUntil(limit: number) {
  if (cursor <= tracked && tracked < limit) observed = length + tracked - cursor
  copied += limit - cursor
  length += limit - cursor
}

export function edit(start: Offset, width: 1 | 2, replacement: 1 | 2) {
  const end = start + width
  if (tracked < 0 || published || start < lastEnd || end > 5) return
  // The reference shifts a surviving unit by the net edits to its left.
  if (tracked >= end) expected += replacement - width
  else if (tracked >= start) expected = -1
  lastEnd = end
  removed += width

  copyUntil(start)
  length += replacement
  cursor = end
}

export function publish() {
  if (tracked < 0 || published) return
  copyUntil(5)
  published = true
}

export const originalCoordinates = () => published || cursor === lastEnd
export const onePass = () => copied + removed === (published ? 5 : lastEnd)
export const positionPreserved = () => !published || observed === expected
