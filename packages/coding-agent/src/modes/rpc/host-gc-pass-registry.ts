/**
 * The opportunistic gc passes this process has in flight, keyed by agent directory. `host-gc-pass.ts`
 * starts them; this leaf only records them, so a caller that must not remove an agent directory under
 * a running pass (a test teardown, senpi#4382) can join them without loading the gc module graph.
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const passesRunning = new Map<string, Promise<void>>();
/** Every sweep in flight, passes included: a directory can have several, and all of them are joined. */
const sweepsRunning = new Map<string, Set<Promise<void>>>();

export function opportunisticHostGcRunning(agentDir: string): boolean {
	return passesRunning.has(agentDir);
}

export function trackOpportunisticHostGc(agentDir: string, pass: Promise<void>): void {
	passesRunning.set(agentDir, pass);
	void pass.finally(() => {
		if (passesRunning.get(agentDir) === pass) passesRunning.delete(agentDir);
	});
	trackHostGcSweep(agentDir, pass);
}

/** Records a sweep that is not the budgeted pass, so it never holds one back; it is joined all the same. */
export function trackHostGcSweep(agentDir: string, sweep: Promise<void>): void {
	const sweeps = sweepsRunning.get(agentDir) ?? new Set();
	sweepsRunning.set(agentDir, sweeps.add(sweep));
	void sweep.finally(() => {
		sweeps.delete(sweep);
		if (sweeps.size === 0 && sweepsRunning.get(agentDir) === sweeps) sweepsRunning.delete(agentDir);
	});
}

/** Resolves once every pass and sweep this process has in flight for `agentDir` has finished; it never rejects. */
export async function settledOpportunisticHostGc(agentDir: string): Promise<void> {
	await Promise.all(sweepsRunning.get(agentDir) ?? []);
}

/** The agent directories with a pass in flight whose `rpc-host-daemon` (where a pass writes) lies inside `path`. */
export function opportunisticHostGcWithin(path: string): readonly string[] {
	return [...sweepsRunning.keys()].filter((agentDir) => contains(path, join(agentDir, "rpc-host-daemon")));
}

export async function settledOpportunisticHostGcWithin(path: string): Promise<void> {
	await Promise.all(opportunisticHostGcWithin(path).map(settledOpportunisticHostGc));
}

// Lexical containment: a removal through another spelling of the same directory (a symlinked alias such
// as macOS /var vs /private/var) is not joined.
function contains(parent: string, child: string): boolean {
	const path = relative(resolve(parent), resolve(child));
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
