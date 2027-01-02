// Run with npx tla@0.0.24 fatal-trap-exit.tla.ts -noTE
// One process, three importers of signal-exit (the lock package, the crash record, the plugin's own copy) in any order,
// and at most one fatal trap at any point. Excludes why the trap is hit and other signals.
// `brk` leaves the program counter on itself, so a handler that returns executes the same trap again.
type Importer = "lock" | "crashRecord" | "pluginCopy";
type Process = "running" | "trapped" | "dead";

const loaded = new Set<Importer>();
const withoutTrap = new Set<Importer>();
let listeners = 0;
let proc: Process = "running";
let returnedToTrap = false;

export const load = (importer: Importer) => {
	if (proc !== "running" || loaded.has(importer)) return;
	withoutTrap.add(importer);
	loaded.add(importer);
	if (!withoutTrap.has(importer)) listeners += 1;
};

export const trap = () => {
	if (proc !== "running") return;
	proc = "trapped";
};

export const deliver = () => {
	if (proc !== "trapped") return;
	if (listeners > 0) returnedToTrap = true;
	else proc = "dead";
};

export const trapNeverReturns = () => !returnedToTrap;
export const noTrapListener = () => listeners === 0;
export const everyImporterIsFiltered = () => [...loaded].every((importer) => withoutTrap.has(importer));
