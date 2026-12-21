// Release chain for the bundled shell: upstream tag -> our build per Windows arch -> conformance run
// -> senpi pin -> senpi release. The upstream tag can be moved; the pin records a commit.
type Arch = "x64" | "arm64"
type Commit = "a" | "b"

let tagAt = "a"
let pinned = "a"
let built = { x64: "none", arm64: "none" }
let published = { x64: "none", arm64: "none" }
let conformedOn = "none"
let pinMerged = false
let released = false
let moves = 0

export function upstreamMovesTag(to: Commit) {
  if (moves >= 2 || to === tagAt) return
  tagAt = to
  moves++
}

export function build(arch: Arch) {
  if (pinMerged) return
  built[arch] = pinned
}

export function publish(arch: Arch) {
  if (built[arch] === "none" || pinMerged) return
  published[arch] = built[arch]
  conformedOn = "none"
}

export function conform() {
  if (published.x64 === "none" || published.arm64 === "none") return
  if (published.x64 !== published.arm64 || published.x64 !== pinned) return
  conformedOn = published.x64
}

export function mergePin() {
  if (pinMerged || conformedOn === "none" || conformedOn !== pinned) return
  pinMerged = true
}

export function release() {
  if (!pinMerged || released) return
  released = true
}

// Every published arch of one version comes from one commit, and it is the pinned one.
export const publishedMatchesPin = () => (published.x64 === "none" || published.x64 === pinned) && (published.arm64 === "none" || published.arm64 === pinned)
// A release ships both arches from the pinned commit, checked by the conformance run.
export const releaseIsWhole = () => !released || (published.x64 === pinned && published.arm64 === pinned && conformedOn === pinned)
