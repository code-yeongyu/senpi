/**
 * The filesystem and process-table steps of the lock-owner protocol (lock-owner.ts), answered synchronously for the
 * session store and asynchronously for the transcript writer. A step that throws is thrown back into the protocol, so
 * its cleanup (a private temp file) still runs.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { uptime } from "node:os";
import { processBootAtMs } from "./extensions/builtin/terminal/process-identity.ts";
import {
	processIsLive,
	processStartTimeMs,
	readDarwinProcess,
	readProcessIdentity,
} from "../utils/process-identity.ts";

export interface LockIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeMs: number;
	readonly file: boolean;
}

/**
 * One filesystem or process-table question. `start` answers with the start instant of the running process wearing a
 * pid, `null` when none runs (gone or exited unreaped), or `undefined` when the platform cannot say.
 */
export type Step =
	| { readonly kind: "stat"; readonly path: string }
	| { readonly kind: "read"; readonly path: string }
	| { readonly kind: "rename"; readonly from: string; readonly to: string }
	| { readonly kind: "create"; readonly path: string; readonly content: string }
	| { readonly kind: "link"; readonly from: string; readonly to: string }
	| { readonly kind: "rmdir"; readonly path: string }
	| { readonly kind: "unlink"; readonly path: string }
	| { readonly kind: "readdir"; readonly path: string }
	| { readonly kind: "start"; readonly pid: number }
	| { readonly kind: "boot" };

export type Steps<T> = Generator<Step, T, unknown>;

export function* ask<T>(step: Step): Steps<T> {
	return (yield step) as T;
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function identity(stats: fs.BigIntStats): LockIdentity {
	return { dev: stats.dev, ino: stats.ino, mtimeMs: Number(stats.mtimeMs), file: stats.isFile() };
}

function code(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

/** An exclusive create fails with EEXIST when a lock is there; any other error is the caller's. */
function exists(error: unknown): boolean {
	return code(error) === "EEXIST";
}

/** Hard links refused by the filesystem rather than by an existing lock. */
function linkUnsupported(error: unknown): boolean {
	return ["ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(String(code(error)));
}

function startSync(pid: number): number | null | undefined {
	if (!processIsLive(pid)) return null;
	if (process.platform === "linux") {
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch {
			return processIsLive(pid) ? undefined : null;
		}
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (fields[0] === "Z") return null;
		const bootSeconds = /^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
		const ticks = Number(fields[19]);
		// Start ticks count USER_HZ (100) from boot, as in the asynchronous probe.
		return bootSeconds === undefined || !Number.isFinite(ticks) ? undefined : Number(bootSeconds) * 1000 + ticks * 10;
	}
	if (process.platform === "darwin") {
		const info = readDarwinProcess(pid);
		if (info === undefined) return undefined;
		return info.zombie ? null : processStartTimeMs(`${info.osStart} UTC`);
	}
	return undefined;
}

function performSync(step: Step): unknown {
	switch (step.kind) {
		case "stat": {
			const stats = fs.statSync(step.path, { bigint: true, throwIfNoEntry: false });
			return stats && identity(stats);
		}
		case "read":
			try {
				return fs.readFileSync(step.path, "utf8");
			} catch (error) {
				if (missing(error)) return undefined;
				throw error;
			}
		case "rename":
			try {
				fs.renameSync(step.from, step.to);
				return true;
			} catch (error) {
				if (missing(error)) return false;
				throw error;
			}
		case "create":
			try {
				fs.writeFileSync(step.path, step.content, { flag: "wx", mode: 0o600 });
				return true;
			} catch (error) {
				if (exists(error)) return false;
				throw error;
			}
		case "link":
			try {
				fs.linkSync(step.from, step.to);
				return "linked";
			} catch (error) {
				if (exists(error)) return "exists";
				if (linkUnsupported(error)) return "unsupported";
				throw error;
			}
		case "rmdir":
			return fs.rmdirSync(step.path);
		case "unlink":
			return fs.rmSync(step.path, { force: true });
		case "readdir":
			try {
				return fs.readdirSync(step.path);
			} catch (error) {
				if (missing(error)) return [];
				throw error;
			}
		case "start":
			return startSync(step.pid);
		case "boot":
			return Date.now() - uptime() * 1000;
	}
}

async function performAsync(step: Step): Promise<unknown> {
	switch (step.kind) {
		case "stat":
			return fsp.stat(step.path, { bigint: true }).then(identity, (error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			});
		case "read":
			return fsp.readFile(step.path, "utf8").catch((error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			});
		case "rename":
			return fsp.rename(step.from, step.to).then(
				() => true,
				(error: unknown) => {
					if (missing(error)) return false;
					throw error;
				},
			);
		case "create":
			return fsp.writeFile(step.path, step.content, { flag: "wx", mode: 0o600 }).then(
				() => true,
				(error: unknown) => {
					if (exists(error)) return false;
					throw error;
				},
			);
		case "link":
			return fsp.link(step.from, step.to).then(
				() => "linked",
				(error: unknown) => {
					if (exists(error)) return "exists";
					if (linkUnsupported(error)) return "unsupported";
					throw error;
				},
			);
		case "rmdir":
			return fsp.rmdir(step.path);
		case "unlink":
			return fsp.rm(step.path, { force: true });
		case "readdir":
			return fsp.readdir(step.path).catch((error: unknown) => {
				if (missing(error)) return [];
				throw error;
			});
		case "start": {
			const seen = await readProcessIdentity(step.pid);
			if (seen.kind === "absent") return null;
			return seen.kind === "present" ? processStartTimeMs(seen.identity) : undefined;
		}
		case "boot":
			return processBootAtMs();
	}
}

export function runSync<T>(steps: Steps<T>): T {
	let next = steps.next();
	while (!next.done) {
		let answer: unknown;
		try {
			answer = performSync(next.value);
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(answer);
	}
	return next.value;
}

export async function runAsync<T>(steps: Steps<T>): Promise<T> {
	let next = steps.next();
	while (!next.done) {
		let answer: unknown;
		try {
			answer = await performAsync(next.value);
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(answer);
	}
	return next.value;
}
