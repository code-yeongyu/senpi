import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const QUARANTINE_ATTRIBUTE = "com.apple.quarantine";

/** Resolved path -> identity of the file the last probe found unmarked. */
const unmarkedFiles = new Map<string, string>();

/**
 * SECURITY: `dlopen()` on a quarantined, non-notarized addon hands control to
 * Gatekeeper, which suspends the process behind an "Apple could not verify ... is
 * free of malware" dialog instead of returning an error. Senpi's prebuilds carry
 * only a linker ad-hoc signature, so a quarantined prebuild is never auto-approved.
 * Detection MUST NOT become removal: clearing the attribute would silently defeat
 * the user's malware protection.
 *
 * Node exposes no `getxattr` binding, so `xattr -p` is the only available channel;
 * it exits 0 only when the attribute is present. Any spawn failure returns `false`
 * so an unreadable attribute never rejects an otherwise loadable prebuild.
 *
 * The probe blocks the thread and every terminal session asks, so a file found
 * unmarked is not probed again until it changes. A mark and a failed probe are
 * never remembered. Links are resolved once: the file whose identity is remembered
 * is the file that was probed, and it must look the same before and after.
 */
export function isQuarantinedNativeFile(modulePath: string, platform: string = process.platform): boolean {
	if (platform !== "darwin") return false;
	if (!existsSync(modulePath)) return false;

	const file = resolveLinks(modulePath);
	if (file === undefined) return probeMark(modulePath) === "present";
	const identity = fileIdentity(file);
	if (identity !== undefined && unmarkedFiles.get(file) === identity) return false;

	const mark = probeMark(file);
	if (mark === "absent" && identity !== undefined && fileIdentity(file) === identity)
		unmarkedFiles.set(file, identity);
	// The caller loads `modulePath`: when its link moved during the probe, the file it leads to now has to answer.
	if (resolveLinks(modulePath) !== file) return probeMark(modulePath) === "present";
	return mark === "present";
}

/** `xattr` exits 1 for a read error too, so only its message proves that the attribute is absent. */
function probeMark(filePath: string): "present" | "absent" | "unknown" {
	const probe = spawnSync("/usr/bin/xattr", ["-p", QUARANTINE_ATTRIBUTE, filePath], {
		encoding: "utf8",
		stdio: ["ignore", "ignore", "pipe"],
		timeout: 2000,
	});
	if (probe.error !== undefined) return "unknown";
	if (probe.status === 0) return "present";
	const absent = probe.status === 1 && probe.stderr.trimEnd().endsWith(`: No such xattr: ${QUARANTINE_ATTRIBUTE}`);
	return absent ? "absent" : "unknown";
}

/** Only the native call resolves like `xattr`: Bun's `realpathSync()` drops `link/..` before it follows the link. */
function resolveLinks(modulePath: string): string | undefined {
	try {
		return realpathSync.native(modulePath);
	} catch {
		return undefined;
	}
}

/**
 * Volumes without extended attributes (exFAT) keep them in a `._` file beside the original, so that file counts too.
 * `undefined` when either file cannot be examined: such a file is probed and not remembered.
 */
function fileIdentity(filePath: string): string | undefined {
	try {
		return `${fileStamp(filePath)}|${fileStamp(join(dirname(filePath), `._${basename(filePath)}`))}`;
	} catch {
		return undefined;
	}
}

/** Setting an extended attribute moves ctime but not mtime, so only ctime shows a new mark. */
function fileStamp(filePath: string): string {
	const stats = statSync(filePath, { bigint: true, throwIfNoEntry: false });
	return stats === undefined ? "absent" : `${stats.dev}:${stats.ino}:${stats.size}:${stats.ctimeNs}`;
}
