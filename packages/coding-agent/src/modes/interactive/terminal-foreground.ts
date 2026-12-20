import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** SIGCONT must not reopen the terminal until the shell has handed our process group the tty. */
export function ownsForegroundTerminal(): boolean {
	if (!process.stdin.isTTY) return true;
	if (process.platform === "linux") {
		try {
			const stat = readFileSync("/proc/self/stat", "utf8");
			// Fields 5 (pgrp) and 8 (tpgid); comm can itself contain spaces and parentheses.
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			return Number(fields[2]) > 0 && fields[2] === fields[5];
		} catch {
			// A container may not mount procfs. Use the same lookup as macOS.
		}
	}
	const result = spawnSync("ps", ["-p", String(process.pid), "-o", "pgid=", "-o", "tpgid="], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 1000,
	});
	if (result.status !== 0) return false;
	const [group, foreground] = result.stdout.trim().split(/\s+/);
	return Number(group) > 0 && group === foreground;
}
