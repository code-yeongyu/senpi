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

/**
 * Reopen the terminal behind fd 1 with its own open file description, or undefined when that is not
 * possible; the caller then keeps the ordinary blocking path.
 */
export function openStdoutTty(flags: number): StdoutTty | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.fstatSync(1);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
	if (!stat.isCharacterDevice()) return undefined;
	const path =
		process.platform === "darwin"
			? darwinPtyPath(stat.rdev)
			: process.platform === "linux"
				? linuxStdoutPath()
				: undefined;
	if (!path?.startsWith("/")) return undefined;
	const fd = openVerifiedTtyFd(path, stat.rdev, flags);
	return fd === undefined ? undefined : { path, rdev: stat.rdev, fd };
}
