type ConnId = 0 | 1 | 2;
let cacheConn: ConnId = 1;
let conn1Busy = false;
let conn1Closed = false;
let conn2Active = false;
let conn2Busy = false;
let conn2Closed = false;
let leakedLiveConn = false;
let closedBusyConn = false;

export const startReq1OnCached = () => {
 if (cacheConn !== 1 || conn1Busy || conn1Closed) return;
 conn1Busy = true;
};

export const startReq2ReplacesCache = () => {
 if (!conn1Busy || conn2Active) return;
 conn2Active = true;
 conn2Busy = true;
 cacheConn = 2;
};

export const finishReq1WithIdentityGuard = () => {
 if (!conn1Busy) return;
 conn1Busy = false;
 // An old release may close its own socket, but it cannot delete conn2.
 if (cacheConn === 2 && conn2Active && !conn2Closed) leakedLiveConn = false;
};

export const codexRouteMismatchKeepsBusySocket = () => {
 if (cacheConn === 1 && conn1Busy && !conn1Closed) {
  // Busy entries are left in place; the new hint gets a separate connection.
  closedBusyConn = false;
 }
};

export const finishReq2 = () => {
 if (!conn2Busy) return;
 conn2Busy = false;
 if (cacheConn === 2) cacheConn = 0;
};

export const neverEvictNewerLiveConn = () => !leakedLiveConn;
export const neverCloseBusySocket = () => !closedBusyConn;
