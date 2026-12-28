// A goal at a turn end: work, wait on a live channel, or stop (goal/monitor-continuation.ts, goal/wait-channels.ts).
// "early" is the period of today, the others are the steps of one, two and four hours; the last one repeats.
type Wait = "early" | "first" | "second" | "last";

let blocked = false;
let running = true;
let live = 2;
let armed = false;
let wait: Wait = "early";
let armedWait: Wait = "early";
let afterWork = false;
let answers: "none" | "check" | "delivery" = "none";
let sameReplies = 0;
// consecutiveContinuations: the cap of a goal that goes round in circles.
let spent = 0;
let nearChecks = 0;
// WaitChannels.allWatched: senpi, or a publisher that says so, notices when a live channel can no longer deliver.
let watched = true;
let joins = 0;
let waitBlocked = false;
// goal.continuationStoppedAt: still active, its parked wait still on the branch, but only a person starts it again.
let stopped = false;
// Channels that are still listed although they can no longer deliver.
let stalled = 0;
// A channel was lost or stalled and the model has not heard of it; the look is the short timer that tells it.
let untold = false;
let lookArmed = false;
let reported = true;
let restarts = 0;
let restartTurns = 0;
let stepKept = true;

function turnEnds() {
  running = false;
  answers = "none";
  untold = false;
  lookArmed = false;
  if (blocked) {
    armed = false;
    return;
  }
  if (live === 0) {
    running = true;
    return;
  }
  if (!armed) armedWait = watched ? wait : "early";
  armed = true;
}

// afterAgentEnd, the turn did something new: a new tool call, a todo change or a person's words, in a re-check as well.
export function endWithWork() {
  if (!running || blocked) return;
  sameReplies = 0;
  nearChecks = 0;
  wait = "early";
  armed = false;
  afterWork = true;
  turnEnds();
}

// nextGoalWaitDelayMs: the step after the one that was just waited.
function grow() {
  wait = armedWait === "early" ? "first" : armedWait === "first" ? "second" : "last";
}

// afterAgentEnd, a re-check that made the same call again and only read something new.
export function endWithPoll() {
  if (!running || blocked || answers !== "check") return;
  sameReplies = 0;
  grow();
  afterWork = false;
  turnEnds();
}

// afterAgentEnd, the same "still waiting" text: #recordAssistantOutput and nextGoalWaitDelayMs.
export function endWithSameReply() {
  if (!running || blocked) return;
  if (answers === "check") grow();
  afterWork = false;
  if (answers === "none") sameReplies++;
  if (sameReplies >= 3) {
    blocked = true;
    waitBlocked = live > 0;
  }
  turnEnds();
}

// update_goal blocked.
export function endBlocked() {
  if (!running) return;
  blocked = true;
  turnEnds();
}

// #setWakeSourceCount: a live channel is a child without the signal, a detached cell or an unknown source.
export function unwatchedJoins() {
  if (!watched || joins > 0 || live === 0 || !reported) return;
  joins++;
  watched = false;
  if (armed) armedWait = "early";
  const dropsTheLook = false;
  if (dropsTheLook) lookArmed = false;
}

// The unwatched channel is gone; the wait goes on from the step it had reached.
export function unwatchedLeaves() {
  watched = true;
}

// #continueIfEligible on the monitor timer.
export function checkDue() {
  if (running || !armed || blocked || !reported) return;
  armed = false;
  const lookSpendsTheCap = false;
  if (lookSpendsTheCap) spent++;
  if (spent > 2) {
    blocked = true;
    waitBlocked = true;
    return;
  }
  running = true;
  answers = "check";
  if (armedWait === "early" && watched) nearChecks++;
}

// A monitor event or a child result starts a turn; an armed re-check stays.
export function channelDelivers() {
  if (running || live === 0 || blocked || stopped || !reported) return;
  running = true;
  answers = "delivery";
}

// #setWakeSourceCount to zero: the drain continuation.
export function channelEnds() {
  if (live !== 1 || running || stopped || !reported) return;
  live = 0;
  watched = true;
  if (blocked) return;
  armed = false;
  running = true;
  answers = "delivery";
  wait = "early";
}

// The continuation guard, and session_start after it: only a restart is left to try to wake the goal.
export function continuationStops() {
  if (running || !armed || blocked || !reported) return;
  stopped = true;
  armed = false;
  lookArmed = false;
}

// WaitChannels.report, someVanished: one channel is gone without a word, and only the counts show it.
export function oneChannelVanishes() {
  if (running || blocked || stopped || live === 0 || !reported) return;
  const before = live;
  live--;
  untold = true;
  const newlyStalled = 0;
  if (live + newlyStalled < before) lookArmed = true;
}

// WaitChannels.report: one channel is still listed but can no longer deliver, and says so.
export function oneChannelStalls() {
  if (running || blocked || stopped || live === 0 || !reported) return;
  live--;
  stalled++;
  untold = true;
  lookArmed = true;
}

// #watchChannels: the short timer tells the model.
export function lookDue() {
  if (running || !lookArmed || blocked) return;
  lookArmed = false;
  armed = false;
  running = true;
  answers = "delivery";
}

// session_start after a reload or a host replacement: the sources report later, restoreParkedWait keeps the wait.
export function restart() {
  if (running || (!armed && !stopped) || blocked || restarts > 0) return;
  restarts++;
  const restoresAStoppedGoal = false;
  if (stopped) {
    armed = restoresAStoppedGoal;
    return;
  }
  reported = false;
  lookArmed = false;
  const before = armedWait;
  const countsAsEnded = false;
  if (countsAsEnded) {
    running = true;
    restartTurns++;
  }
  armedWait = before;
  stepKept = armedWait === before;
}

// Every source reported the channels the parked wait was recorded with.
export function sourcesReport() {
  if (reported) return;
  reported = true;
  lookArmed = untold;
}

// A source reported fewer channels, or none reported in time.
export function sourceComesBackWithLess() {
  if (reported || live === 0) return;
  reported = true;
  live--;
  untold = true;
  lookArmed = true;
}

export const quietWaitIsCheap = () => nearChecks <= 2;
export const waitNeverBlocks = () => !waitBlocked;
export const unwatchedIsLookedAtEarly = () => watched || !armed || armedWait === "early";
export const neverStallsUnnoticed = () => running || armed || blocked || stopped;
export const deadChannelIsTold = () => !untold || running || lookArmed || !reported || blocked || stopped;
export const stoppedStaysStopped = () => !stopped || !armed;
export const restartCostsNoTurn = () => restartTurns === 0;
export const restartKeepsTheStep = () => stepKept;
export const workIsCheckedEarly = () => !afterWork || !armed || armedWait === "early";
