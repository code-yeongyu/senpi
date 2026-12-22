import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

export interface StdoutTty {
	readonly path: string;
	readonly rdev: number;
	readonly fd: number;
}

export function closeFdQuietly(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		fs.closeSync(fd);
	} catch {}
}

/** Open a terminal by path, only if it is the device `expectedRdev` names. Never makes it the controlling terminal. */
export function openVerifiedTtyFd(ttyPath: string, expectedRdev: number, flags: number): number | undefined {
	let fd: number | undefined;
	try {
		if (fs.statSync(ttyPath).rdev !== expectedRdev) return undefined;
		fd = fs.openSync(ttyPath, flags | fs.constants.O_NOCTTY);
		const stat = fs.fstatSync(fd);
		if (stat.isCharacterDevice() && stat.rdev === expectedRdev) return fd;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	closeFdQuietly(fd);
	return undefined;
}

function linuxStdoutPath(): string | undefined {
	try {
		return fs.readlinkSync("/proc/self/fd/1");
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
}

/** macOS names pty terminals /dev/ttysNNN after the device's minor number, the low 24 bits of st_rdev. */
function darwinPtyPath(rdev: number): string {
	return `/dev/ttys${String(rdev & 0xffffff).padStart(3, "0")}`;
}

function darwinTtyCommandPath(): string | undefined {
	let probeFd: number | undefined;
	try {
		// Bun refuses fd 1 itself as a child's stdin.
		probeFd = fs.openSync("/dev/fd/1", fs.constants.O_RDONLY);
		return execFileSync("/usr/bin/tty", [], {
			stdio: [probeFd, "pipe", "ignore"],
			encoding: "utf8",
			timeout: 1000,
		}).trim();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	} finally {
		closeFdQuietly(probeFd);
	}
}

/** Reopen the terminal behind fd 1 with its own open file description, or undefined when fd 1 is not a terminal. */
export function openStdoutTty(flags: number): StdoutTty | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.fstatSync(1);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
	if (!stat.isCharacterDevice()) return undefined;
	const lookups =
		process.platform === "darwin"
			? [() => darwinPtyPath(stat.rdev), darwinTtyCommandPath]
			: process.platform === "linux"
				? [linuxStdoutPath]
				: [];
	for (const lookup of lookups) {
		const path = lookup();
		if (!path?.startsWith("/")) continue;
		const fd = openVerifiedTtyFd(path, stat.rdev, flags);
		if (fd !== undefined) return { path, rdev: stat.rdev, fd };
	}
	return undefined;
}
