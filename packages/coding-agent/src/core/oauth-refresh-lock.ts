import { execFile } from "node:child_process";
import { lstat, readFile, readlink, rmdir, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { processIsLive } from "../utils/process-identity.ts";
import { exactStartOf } from "../utils/process-start-identity.ts";
import { readKernelProcessIdentity } from "./kernel-process-identity.ts";
import { lockOwnerRecord } from "./lock-owner.ts";

let ownIdentity: ReturnType<typeof readOwnIdentity> | undefined;

/** Read once: a waiter asks on every try, and on macOS the boot id takes a process to read. */
function localIdentity(): ReturnType<typeof readOwnIdentity> {
	ownIdentity ??= readOwnIdentity()
		.catch(() => undefined)
		.then((identity) => {
			// A failed read is not kept: one busy moment must not cost this process the early takeover for good.
			if (!identity?.boot) ownIdentity = undefined;
			return identity;
		});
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

async function directoryId(path: string): Promise<string | undefined> {
	const stat = await lstat(path, { bigint: true });
	return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : undefined;
}

/** Keep the directory empty: older versions remove it with rmdir and compare the entire sibling token. */
export async function refreshOwnerRecord(dir: string): Promise<string> {
	const record = lockOwnerRecord();
	const identity = await localIdentity();
	if (!identity?.boot) return record;
	return JSON.stringify({ ...JSON.parse(record), ...identity, directory: await directoryId(dir) });
}

/** Whether the recorded owner is proven gone. Whatever cannot be read or compared is not. */
async function ownerDied(raw: string, id: string): Promise<boolean> {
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
		return false;
	const { pid, exactStart } = owner;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
	if (typeof exactStart !== "string") return false;
	const local = await localIdentity();
	if (!local?.boot || owner.boot !== local.boot || owner.pidNamespace !== local.pidNamespace) return false;
	const valid =
		process.platform === "linux"
			? exactStart.startsWith(`linux:${local.boot}:`) && /^linux:[^:]+:\d+$/.test(exactStart)
			: /^darwin:\d+\.\d{6}$/.test(exactStart);
	if (!valid) return false;
	if (!processIsLive(pid) || (await readKernelProcessIdentity(pid))?.zombie) return true;
	const observed = await exactStartOf(pid);
	return observed !== undefined && observed !== exactStart;
}

async function deadOwner(dir: string): Promise<{ id: string; raw: string } | undefined> {
	try {
		const id = await directoryId(dir);
		const raw = await readFile(`${dir}.owner`, "utf8");
		return id !== undefined && (await ownerDied(raw, id)) ? { id, raw } : undefined;
	} catch {
		return undefined;
	}
}

const ignoreMissing = (error: NodeJS.ErrnoException): void => {
	if (error.code !== "ENOENT") throw error;
};

/**
 * Frees the lock of a proven dead owner before its 30 seconds are over. Every other lock keeps the age rule of the lock
 * library. The short store lock orders competing reapers, and the same directory and owner are checked again under it. The
 * age rule does not take that lock, so a takeover by age in the instant between that check and the removal is not excluded.
 */
export async function refreshLockRecheck(dir: string) {
	const previous = await deadOwner(dir);
	if (!previous) return undefined;
	return async (assertHeld: () => void) => {
		const current = await deadOwner(dir);
		if (current?.id !== previous.id || current.raw !== previous.raw) return;
		assertHeld();
		await unlink(`${dir}.owner`).catch(ignoreMissing);
		await rmdir(dir).catch(ignoreMissing);
	};
}
