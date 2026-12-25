import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const QUARANTINE_ATTRIBUTE = "com.apple.quarantine";

/** Coarsest time step of a volume that stores extended attributes itself is 1 s (HFS+); a second one is margin. */
const SETTLED_MS = 2000;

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
 * `undefined` for a file that must be probed every time: one that cannot be examined, one with a `._` file beside it, or
 * one that changed so recently that a new mark could still get the same ctime.
 * Volumes without extended attributes (exFAT, FAT) keep them in that file, and FAT times are too coarse to show a new
 * mark in an existing one. Everywhere else a new mark moves ctime, but not mtime.
 */
function fileIdentity(filePath: string): string | undefined {
	try {
		const attributeFile = join(dirname(filePath), `._${basename(filePath)}`);
		if (statSync(attributeFile, { throwIfNoEntry: false }) !== undefined) return undefined;
		const { dev, ino, size, ctimeMs, ctimeNs } = statSync(filePath, { bigint: true });
		if (Date.now() - Number(ctimeMs) < SETTLED_MS) return undefined;
		return `${dev}:${ino}:${size}:${ctimeNs}`;
	} catch {
		return undefined;
	}
}
