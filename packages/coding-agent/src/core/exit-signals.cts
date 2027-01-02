// signal-exit 3 reads this shared array when the first exit hook is installed.
// Load before proper-lockfile (which installs one on import) and the crash recorder.
// A synchronous trap can repeat before the event loop gets to re-raise it (senpi#10266).
const signals = require("signal-exit/signals.js");

for (const signal of ["SIGTRAP", "SIGSYS"]) {
	const index = signals.indexOf(signal);
	if (index !== -1) signals.splice(index, 1);
}
// Keep this a CommonJS module. Bun evaluates a CommonJS dependency before
// preceding ESM side effects, which would let the lock package register first.
module.exports = {};
