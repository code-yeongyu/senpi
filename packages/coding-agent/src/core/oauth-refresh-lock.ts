import { execFile } from "node:child_process";
import { lstat, readFile, readlink, rmdir, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { processIsLive } from "../utils/process-identity.ts";
import { exactStartOf } from "../utils/process-start-identity.ts";
import { lockWithLossHandling } from "./file-lock.ts";
import { lockOwnerRecord } from "./lock-owner.ts";
import { FILE_STORAGE_LOCK_OPTIONS, isLockError } from "./lockfile-policy.ts";

async function localIdentity() {
	const exactStart = await exactStartOf(process.pid);
	if (!exactStart) return undefined;
	if (process.platform === "linux") {
		if ((await readlink("/proc/self")) !== String(process.pid)) return undefined;
		const pidNamespace = await readlink("/proc/self/ns/pid");
		return { exactStart, pidNamespace, boot: exactStart.split(":")[1] };
	}
	const { stdout } = await promisify(execFile)("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 1000 });
	return { exactStart, pidNamespace: "darwin", boot: stdout.trim() };
}

async function directory(path: string) {
	const stat = await lstat(path, { bigint: true });
	if (!stat.isDirectory()) return undefined;
	return { id: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, modified: Number(stat.mtimeMs) };
}

/** Keep the directory empty: older versions remove it with rmdir and compare the entire sibling token. */
export async function refreshOwnerRecord(dir: string): Promise<string> {
	const record = lockOwnerRecord();
	const identity = await localIdentity().catch(() => undefined);
	if (!identity?.boot) return record;
	return JSON.stringify({ ...JSON.parse(record), ...identity, directory: (await directory(dir))?.id });
}

async function ownerState(raw: string, id: string): Promise<"live" | "dead" | "unknown"> {
	const owner: unknown = JSON.parse(raw);
	if (
		!owner ||
		typeof owner !== "object" ||
		!("pid" in owner) ||
		!("exactStart" in owner) ||
		!("directory" in owner) ||
		owner.directory !== id ||
		!("pidNamespace" in owner) ||
		!("boot" in owner)
	)
		return "unknown";
	const { pid, exactStart } = owner;
	if (
		typeof pid !== "number" ||
		!Number.isInteger(pid) ||
		pid < 1 ||
		pid > 0x7fffffff ||
		typeof exactStart !== "string"
	)
		return "unknown";
	const local = await localIdentity();
	if (!local?.boot || owner.boot !== local.boot || owner.pidNamespace !== local.pidNamespace) return "unknown";
	const valid =
		process.platform === "linux"
			? exactStart.startsWith(`linux:${local.boot}:`) && /^linux:[^:]+:\d+$/.test(exactStart)
			: /^darwin:\d+\.\d{6}$/.test(exactStart);
	if (!valid) return "unknown";
	if (!processIsLive(pid)) return "dead";
	const observed = await exactStartOf(pid);
	if (observed === undefined) return "unknown";
	return observed === exactStart ? "live" : "dead";
}

async function abandoned(dir: string) {
	const entry = await directory(dir);
	if (!entry) return undefined;
	const raw = await readFile(`${dir}.owner`, "utf8").catch(() => "");
	const state = await ownerState(raw, entry.id).catch(() => "unknown");
	if (state === "live" || (state === "unknown" && Date.now() - entry.modified <= FILE_STORAGE_LOCK_OPTIONS.stale))
		return undefined;
	return { ...entry, raw };
}

/** Serialize only competing reapers, never the exchange, under the store's existing short lock. */
export async function reclaimRefreshLock(store: string, dir: string): Promise<boolean> {
	const previous = await abandoned(dir).catch(() => undefined);
	if (!previous) return false;
	const guard = await lockWithLossHandling(store, FILE_STORAGE_LOCK_OPTIONS).catch((error: unknown) => {
		if (!isLockError(error)) throw error;
		return undefined;
	});
	if (!guard) return false;
	try {
		const current = await abandoned(dir);
		if (
			!current ||
			current.id !== previous.id ||
			current.raw !== previous.raw ||
			current.modified !== previous.modified
		)
			return false;
		guard.assertHeld();
		await unlink(`${dir}.owner`).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		await rmdir(dir);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	} finally {
		await guard.release();
	}
}
