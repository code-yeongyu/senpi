// One shell command, read unit by unit: once as the shell splits it and once as the permission check does. A word
// that starts outside the folder is a path the command can open. The command runs only after the check has read
// all of it and every such path has its answer.
type Word = "none" | "begun" | "inside" | "outside"
type Phase = "reading" | "asking" | "running" | "refused"
let phase: Phase = "reading"
let units = 0
let quoted = false
let shellWord: Word = "none"
let checkWord: Word = "none"
let opens = false
let asks = false
let approved = false

const extend = (word: Word, outside: boolean): Word =>
  word === "none" || word === "begun" ? (outside ? "outside" : "inside") : word

function endShellWord() {
  if (shellWord === "outside") opens = true
  shellWord = "none"
}

function endCheckWord() {
  if (checkWord === "outside") asks = true
  checkWord = "none"
}

export function letter(outside: boolean) {
  if (phase !== "reading" || units === 5) return
  units++
  shellWord = extend(shellWord, outside)
  checkWord = extend(checkWord, outside)
}

export function quote() {
  if (phase !== "reading" || units === 5) return
  units++
  quoted = !quoted
  if (shellWord === "none") shellWord = "begun"
  if (checkWord === "none") checkWord = "begun"
}

export function separator() {
  if (phase !== "reading" || units === 5) return
  units++
  if (quoted) {
    shellWord = extend(shellWord, false)
    checkWord = extend(checkWord, false)
    return
  }
  endShellWord()
  endCheckWord()
}

export function finish() {
  if (phase !== "reading" || quoted) return
  endShellWord()
  endCheckWord()
  phase = asks ? "asking" : "running"
}

export function answer(yes: boolean) {
  if (phase !== "asking") return
  approved = yes
  phase = yes ? "running" : "refused"
}

export const opensOnlyWhatWasAnswered = () => phase !== "running" || !opens || approved
export const asksOnlyForAPath = () => !asks || opens
