import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

function sameGroup(group = "", foreground = ""): boolean | undefined {
	if (!/^[1-9]\d*$/.test(group) || !/^[1-9]\d*$/.test(foreground)) return undefined;
	return group === foreground;
}

/** Only a confirmed background job should stop again. Otherwise every fg could re-suspend the TUI. */
export function ownsForegroundTerminal(): boolean {
	if (!process.stdin.isTTY) return true;
	if (process.platform === "linux") {
		try {
			const stat = readFileSync("/proc/self/stat", "utf8");
			// Fields 5 (pgrp) and 8 (tpgid); comm can itself contain spaces and parentheses.
			const end = stat.lastIndexOf(") ");
			if (end !== -1) {
				const fields = stat.slice(end + 2).split(/\s+/);
				const match = sameGroup(fields[2], fields[5]);
				if (match !== undefined) return match;
			}
		} catch {
			// A container may not mount procfs. Use the same lookup as macOS.
		}
	}
	try {
		const result = spawnSync("ps", ["-p", String(process.pid), "-o", "pgid=", "-o", "tpgid="], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 1000,
		});
		if (result.error || result.status !== 0 || !result.stdout) return true;
		const groups = result.stdout.trim().split(/\s+/);
		if (groups.length !== 2) return true;
		return sameGroup(groups[0], groups[1]) ?? true;
	} catch {
		return true;
	}
}
