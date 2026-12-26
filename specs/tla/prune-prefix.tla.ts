// After old tool groups are exhausted: three old messages, one protected request.
// Each costs one unit. Compare the batch cut with the shortest legal cut.
type Budget = 0 | 1 | 2 | 3 | 4
let target = -1
let cut = 0
let published = false

export function start(budget: Budget) {
  if (target !== -1) return
  target = budget
}

export function advance() {
  if (target < 0 || published) return
  if (cut < 3 && 4 - cut > target) {
    cut++
    return
  }
  published = true
}

export const keepRequest = () => cut <= 3
export const minimalCut = () => cut === 0 || 4 - cut >= target
export const fitOrProtected = () => !published || cut === 3 || 4 - cut <= target
