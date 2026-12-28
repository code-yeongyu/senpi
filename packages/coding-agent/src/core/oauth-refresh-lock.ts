import { execFile } from "node:child_process";
import { lstat, readFile, readlink, rmdir, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { processIsLive } from "../utils/process-identity.ts";
import { exactStartOf } from "../utils/process-start-identity.ts";
import { readKernelProcessIdentity } from "./kernel-process-identity.ts";
import { lockOwnerRecord } from "./lock-owner.ts";
import { FILE_STORAGE_LOCK_OPTIONS } from "./lockfile-policy.ts";

let ownIdentity: ReturnType<typeof readOwnIdentity> | undefined;

/** Read once: a waiter asks on every try, and on macOS the boot id takes a process to read. */
function localIdentity(): ReturnType<typeof readOwnIdentity> {
	ownIdentity ??= readOwnIdentity().catch(() => undefined);
	return ownIdentity;
}

async function readOwnIdentity() {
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
	const identity = await localIdentity();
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
	if (!processIsLive(pid) || (await readKernelProcessIdentity(pid))?.zombie) return "dead";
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

/** Only competing reapers need the short store lock. Recheck the same directory under it. */
export async function refreshLockRecheck(dir: string) {
	const previous = await abandoned(dir).catch(() => undefined);
	if (!previous) return undefined;
	return async (assertHeld: () => void) => {
		const current = await abandoned(dir).catch(() => undefined);
		if (
			!current ||
			current.id !== previous.id ||
			current.raw !== previous.raw ||
			current.modified !== previous.modified
		)
			return;
		assertHeld();
		await unlink(`${dir}.owner`).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		await rmdir(dir);
	};
}
