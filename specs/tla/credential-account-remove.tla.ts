// #9296: removal derives from the lock-held credential, preserving a refresh or login
// committed after the removal request started.
type Mode = "refresh" | "login";
type Phase = "ready" | "removing" | "done";

let mode: Mode = "refresh";
let phase: Phase = "ready";
let target = "work";
let accounts = ["default-old", "work"];
let captured = [];
let refreshed = false;
let loggedIn = false;

function contains(name: string) {
  return accounts.includes(name);
}

function reset(nextMode: Mode) {
  mode = nextMode;
  phase = "ready";
  target = nextMode === "refresh" ? "work" : "only";
  accounts = nextMode === "refresh" ? ["default-old", "work"] : ["only"];
  captured = [];
  refreshed = false;
  loggedIn = false;
}

export function resetRefresh() {
  reset("refresh");
}

export function resetLogin() {
  reset("login");
}

export function beginRemove() {
  if (phase !== "ready") return;
  phase = "removing";
  captured = [...accounts];
}

export function refreshB() {
  if (mode !== "refresh" || phase !== "removing" || refreshed) return;
  accounts = accounts.map((account) =>
    account === "default-old" ? "default-refreshed" : account,
  );
  refreshed = true;
}

export function loginFresh() {
  if (mode !== "login" || phase !== "removing" || loggedIn) return;
  accounts = [...accounts, "fresh"];
  loggedIn = true;
}

// The implementation computes removeSlot(current, target) from the lock-held current.
export function commitRemove() {
  if (phase !== "removing") return;
  accounts = accounts.filter((account) => account !== target);
  phase = "done";
}

export const noRefreshLost = () =>
  !(
    mode === "refresh" &&
    refreshed &&
    phase === "done" &&
    contains("default-old")
  );
export const noConcurrentLoginWiped = () =>
  !(mode === "login" && loggedIn && phase === "done" && !contains("fresh"));
export const removalOnlyDropsTarget = () =>
  phase !== "done" ||
  (mode === "refresh" ? !contains("work") : !contains("only"));
export const capturedBeforeCommit = () =>
  phase === "ready" || captured.length > 0;
