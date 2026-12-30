import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { descendants, readProcessTable } from "../../.agents/skills/senpi-qa/scripts/lib/resource-sampler.mjs";
import type { Sample } from "./path.ts";

const TRACER = "strace";
/** The process has ended, or it belongs to another user. */
const OUT_OF_REACH = new Set<unknown>(["ENOENT", "ESRCH", "EACCES"]);

/** Returns what `access` reads below /proc, or undefined when that process has ended or refuses. */
export function ifReadable<T>(access: () => T): T | undefined {
	try {
		return access();
	} catch (error) {
		if (error instanceof Error && "code" in error && OUT_OF_REACH.has(error.code)) return undefined;
		throw error;
	}
}

/** The pids of every process a sample has running: those with its home in their environment, and all below them. */
export async function processesOf(sample: Sample): Promise<readonly number[]> {
	const home = `HOME=${dirname(sample.cwd)}`;
	const rows = (await readProcessTable()).filter((row) => row.command?.endsWith("<defunct>") !== true);
	const own = rows.filter(({ pid }) =>
		ifReadable(() => readFileSync(`/proc/${pid}/environ`, "utf8"))
			?.split("\0")
			.includes(home),
	);
	const members = new Set([...own, ...own.flatMap((row) => descendants(rows, row.pid))]);
	return [...members].filter((row) => row.command?.startsWith(TRACER) !== true).map((row) => row.pid);
}
