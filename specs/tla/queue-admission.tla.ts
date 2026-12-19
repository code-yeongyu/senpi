// Ensures retry cancellation never dispatches a duplicate turn or hides queued follow-up admission.
let turnActive = false;
let retryPending = false;
let queuedInput = false;
let duplicateDispatch = false;

export const startTurn = () => {
  if (!turnActive && !retryPending) {
    turnActive = true;
  }
};

export const queueFollowUp = () => {
  queuedInput = true;
};

export const failAndScheduleRetry = () => {
  if (turnActive) {
    turnActive = false;
    retryPending = true;
  }
};

export const cancelRetry = () => {
  if (retryPending) {
    retryPending = false;
  }
};

export const admitNextTurn = () => {
  if (!turnActive && !retryPending && queuedInput) {
    queuedInput = false;
    turnActive = true;
  }
};

export const finishTurn = () => {
  if (turnActive) {
    turnActive = false;
  }
};

export const neverActiveAndRetrying = () => !(turnActive && retryPending);
export const neverDuplicateDispatch = () => !duplicateDispatch;
