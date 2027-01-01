import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface TraceCounts {
	readonly filesOpened: number;
	readonly processesSpawned: number;
	readonly moduleLoads: number;
}

const MODULE_FILE = /\.(?:[cm]?[jt]sx?|node|wasm)$/;
const LINE = /^(\d+\.\d+) (\w+)\((.*)\)\s+= \d+/;

/** Prefix for a command so strace writes one file per thread into `dir`: lines of two threads never interleave. */
export function traceCommand(dir: string): readonly string[] {
	mkdirSync(dir, { recursive: true });
	const calls = "trace=open,openat,openat2,fork,vfork,clone,clone3";
	return [
		"strace",
		"-qq",
		"-ff",
		"-ttt",
		"--seccomp-bpf",
		"-e",
		calls,
		"-e",
		"status=successful",
		"-o",
		join(dir, "t"),
	];
}

/** Counts the calls made at or after `sinceEpochMs`. */
export function readTrace(dir: string, sinceEpochMs: number): TraceCounts {
	let filesOpened = 0;
	let processesSpawned = 0;
	const modules = new Set<string>();
	for (const file of readdirSync(dir)) {
		for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
			const [, seconds, call, args] = LINE.exec(line) ?? [];
			if (call === undefined || args === undefined || Number(seconds) * 1000 < sinceEpochMs) continue;
			if (!call.startsWith("open")) {
				if (!args.includes("CLONE_THREAD")) processesSpawned++;
				continue;
			}
			if (args.includes("O_DIRECTORY")) continue;
			filesOpened++;
			const path = /"([^"]*)"/.exec(args)?.[1];
			if (path !== undefined && MODULE_FILE.test(path)) modules.add(path);
		}
	}
	return { filesOpened, processesSpawned, moduleLoads: modules.size };
}
