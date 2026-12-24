import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const QUARANTINE_ATTRIBUTE = "com.apple.quarantine";

/** Path -> identity of the file the last probe found unmarked. */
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
 * never remembered. The identity is read before the probe: a mark set while the
 * probe runs leaves a stale identity behind, and the next call probes again.
 */
export function isQuarantinedNativeFile(modulePath: string, platform: string = process.platform): boolean {
	if (platform !== "darwin") return false;
	const identity = fileIdentity(modulePath);
	if (identity === undefined || unmarkedFiles.get(modulePath) === identity) return false;

	const probe = spawnSync("/usr/bin/xattr", ["-p", QUARANTINE_ATTRIBUTE, modulePath], {
		stdio: ["ignore", "ignore", "ignore"],
		timeout: 2000,
	});

	if (probe.error === undefined && probe.status === 1) unmarkedFiles.set(modulePath, identity);
	return probe.error === undefined && probe.status === 0;
}

/** Volumes without extended attributes (exFAT) keep them in a `._` file beside the original, so that file counts too. */
function fileIdentity(modulePath: string): string | undefined {
	const stamp = fileStamp(modulePath);
	if (stamp === undefined) return undefined;
	return `${stamp}|${fileStamp(join(dirname(modulePath), `._${basename(modulePath)}`))}`;
}

/** Setting an extended attribute moves ctime but not mtime, so only ctime shows a new mark. */
function fileStamp(filePath: string): string | undefined {
	try {
		const { dev, ino, size, ctimeNs } = statSync(filePath, { bigint: true });
		return `${dev}:${ino}:${size}:${ctimeNs}`;
	} catch {
		return undefined;
	}
}
