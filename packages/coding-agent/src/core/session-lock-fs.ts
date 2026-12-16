import type * as nodeFs from "node:fs";
import { removeOwnerToken } from "./lock-owner.ts";

/**
 * The fs a session-store lock runs proper-lockfile through: it learns the acquired directory's identity and removes the
 * lock (with its owner record) only while the directory is still that one, including at exit cleanup.
 */
export function sessionLockFs(base: typeof nodeFs) {
	let held = false;
	let ownerDir: string | undefined;
	let owner: nodeFs.BigIntStats | undefined;
	let mtimeNs: bigint | undefined;
	return {
		acquired() {
			// The last stat before lockSync returns is the new directory's precision
			// probe, even when acquisition first inspected a stale lock.
			held = true;
			mtimeNs = owner?.mtimeNs;
			return ownerDir;
		},
		fs: {
			...base,
			statSync(dir: string) {
				// Keep the library's normal Date rounding for heartbeats. Node's bigint
				// stats truncate the timestamp and can falsely report a lost millisecond.
				if (held) return base.statSync(dir);
				owner = base.statSync(dir, { bigint: true });
				ownerDir = dir;
				return owner;
			},
			utimesSync(dir: string, atime: Date, mtime: Date) {
				base.utimesSync(dir, atime, mtime);
				// Only a successful heartbeat advances our timestamp. Read back the
				// filesystem's precision without replacing the acquired identity.
				if (held) mtimeNs = base.statSync(dir, { bigint: true }).mtimeNs;
			},
			rmdirSync(dir: string) {
				if (!held) {
					// Invalidate the stale holder's token before taking over its directory.
					removeOwnerToken(dir, base.unlinkSync);
				} else {
					// Check at removal, including exit cleanup. A later caller must never
					// have to finish this release or wait for a pending owner check.
					const current = base.statSync(dir, { bigint: true, throwIfNoEntry: false });
					if (
						!owner ||
						!current ||
						current.dev !== owner.dev ||
						current.ino !== owner.ino ||
						current.birthtimeNs !== owner.birthtimeNs ||
						current.mtimeNs !== mtimeNs
					) {
						return;
					}
					removeOwnerToken(dir, base.unlinkSync);
				}
				base.rmdirSync(dir);
			},
		},
	};
}
