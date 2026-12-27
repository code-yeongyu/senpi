// A cached stream may overlap a second acquisition. Codex uses a separate
// socket on a busy hint mismatch; Responses may publish a replacement.
let cache = 1;
let busy = false;
let open = true;
let secondStarted = false;
let replacementLive = false;

export function acquireFirst() {
  if (cache !== 1 || !open || busy) return;
  busy = true;
}

export function codexHintMismatch() {
  if (cache !== 1 || secondStarted) return;
  secondStarted = true;
  if (!busy) {
    open = false;
    cache = 2;
    replacementLive = true;
  }
}

export function responsesReplacement() {
  if (!busy || secondStarted) return;
  secondStarted = true;
  cache = 2;
  replacementLive = true;
}

export function releaseFirst() {
  if (!busy) return;
  busy = false;
  open = false;
  if (cache === 1) cache = 0;
}

export function expireFirst() {
  if (busy) return;
  open = false;
  if (cache === 1) cache = 0;
}

export const leasedSocketStaysOpen = () => !busy || open;
export const replacementKeepsItsSlot = () => !replacementLive || cache === 2;
