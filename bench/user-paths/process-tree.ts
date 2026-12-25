import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { descendants } from "../../.agents/skills/senpi-qa/scripts/lib/resource-sampler.mjs";
import { BenchError } from "./errors.ts";

/** /proc reports CPU time in USER_HZ ticks, which is 100 per second on every Linux architecture omo ships for. */
const MS_PER_TICK = 10;
const KILL_LIMIT_MS = 5_000;
const TRACER = "strace";

export interface TreeReading {
	readonly cpuMs: number;
	readonly peakRssMb: number;
	readonly bytesRead: number;
	readonly bytesWritten: number;
}

interface ProcessRow {
	readonly pid: number;
	readonly ppid: number;
	readonly command: string;
	readonly zombie: boolean;
	readonly cpuMs: number;
}

const errorCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);

/** Runs `access` on a process, or returns undefined when the process has ended. */
function whileRunning<T>(pid: number, access: () => T): T | undefined {
	try {
		return access();
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ESRCH") return undefined;
		// A finished child that its parent has not collected refuses access; a running process must not.
		if (code === "EACCES" && readRow(pid)?.zombie !== false) return undefined;
		throw error;
	}
}

const readProc = (pid: number, file: string): string | undefined =>
	whileRunning(pid, () => readFileSync(`/proc/${pid}/${file}`, "utf8"));

function readRow(pid: number): ProcessRow | undefined {
	const stat = readProc(pid, "stat");
	if (stat === undefined) return undefined;
	// The command is in parentheses and may contain spaces or parentheses itself.
	const close = stat.lastIndexOf(")");
	const fields = stat.slice(close + 2).split(" ");
	// utime, stime, and the same two for children that were waited for.
	const ticks = fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0);
	return {
		pid,
		ppid: Number(fields[1]),
		command: stat.slice(stat.indexOf("(") + 1, close),
		zombie: fields[0] === "Z",
		cpuMs: ticks * MS_PER_TICK,
	};
}

/** Empty for a process that refuses, as other users' processes and system services do. */
function environmentOf(pid: number): readonly string[] {
	try {
		return readProc(pid, "environ")?.split("\0") ?? [];
	} catch (error) {
		if (errorCode(error) === "EACCES") return [];
		throw error;
	}
}

const field = (text: string | undefined, name: string): number =>
	Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text ?? "")?.[1] ?? 0);

/**
 * Every process one sample started: the descendants of the root, plus any process whose environment names the
 * sample's own home, so a helper that detached from omo is still counted and still stopped.
 */
export class ProcessTree {
	readonly #rootPid: number;
	readonly #homeEntry: string;

	constructor(rootPid: number, home: string) {
		this.#rootPid = rootPid;
		this.#homeEntry = `HOME=${home}`;
	}

	read(): TreeReading {
		let cpuMs = 0;
		let peakRssKb = 0;
		let bytesRead = 0;
		let bytesWritten = 0;
		for (const row of this.#measured()) {
			const io = readProc(row.pid, "io");
			cpuMs += row.cpuMs;
			peakRssKb += field(readProc(row.pid, "status"), "VmHWM");
			bytesRead += field(io, "rchar");
			bytesWritten += field(io, "wchar");
		}
		return { cpuMs, peakRssMb: peakRssKb / 1024, bytesRead, bytesWritten };
	}

	/** Lowers every process's peak RSS to its current RSS, so the next reading covers only what follows. */
	resetPeaks(): void {
		for (const { pid } of this.#measured()) {
			whileRunning(pid, () => writeFileSync(`/proc/${pid}/clear_refs`, "5"));
		}
	}

	/** Kills the tree and returns once none of it runs. */
	async kill(): Promise<void> {
		const deadline = performance.now() + KILL_LIMIT_MS;
		for (;;) {
			const live = this.#members().filter((row) => !row.zombie);
			if (live.length === 0) return;
			if (performance.now() > deadline) {
				throw new BenchError(`still running after SIGKILL: ${live.map((row) => row.command).join(", ")}`);
			}
			for (const { pid } of live) {
				whileRunning(pid, () => process.kill(pid, "SIGKILL"));
			}
			await Bun.sleep(5);
		}
	}

	#measured(): readonly ProcessRow[] {
		return this.#members().filter((row) => row.command !== TRACER);
	}

	#members(): readonly ProcessRow[] {
		const rows = readdirSync("/proc")
			.filter((name) => /^\d+$/.test(name))
			.map((name) => readRow(Number(name)))
			.filter((row) => row !== undefined);
		const below = new Set<number>(descendants(rows, this.#rootPid).map((row: ProcessRow) => row.pid));
		return rows.filter(
			(row) => row.pid === this.#rootPid || below.has(row.pid) || environmentOf(row.pid).includes(this.#homeEntry),
		);
	}
}
