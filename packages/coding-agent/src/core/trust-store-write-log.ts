import { dirname } from "node:path";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { canonicalizePathStrict, resolvePath } from "../utils/paths.ts";

type SavedDecision = boolean | null | "no_inherit";

/** A saved word that ends the person's trust in a folder. */
export type TrustWithdrawal = false | "no_inherit";

export function withdrawalIn(saved: SavedDecision): TrustWithdrawal | undefined {
	return saved === false || saved === "no_inherit" ? saved : undefined;
}

/**
 * The decisions saved through `ProjectTrustStore` in this realm, by any engine copy, newest per store key, so a settings
 * manager learns of a saved "Do not trust" at its next read without touching the disk.
 */
interface TrustStoreWriteLog {
	readonly sequence: () => number;
	readonly record: (updates: readonly { readonly key: string; readonly decision: SavedDecision }[]) => void;
	readonly latest: (key: string) => { readonly sequence: number; readonly decision: SavedDecision } | undefined;
}

const writeLog = realmRegistry(
	"@code-yeongyu/senpi/trust-store-write-log/v1",
	(): TrustStoreWriteLog => {
		const latestWrite = new Map<string, { readonly sequence: number; readonly decision: SavedDecision }>();
		let sequence = 0;
		return {
			sequence: () => sequence,
			record: (updates) => {
				sequence += 1;
				for (const { key, decision } of updates) latestWrite.set(key, { sequence, decision });
			},
			latest: (key) => latestWrite.get(key),
		};
	},
	(value): value is TrustStoreWriteLog => hasFunctions(value, ["sequence", "record", "latest"]),
);

/**
 * The canonical folder the trust store keys a decision by: the store's file entries, this log, and every reader of a
 * folder's trust use this one key, so a folder opened through a symlink and the same folder saved by its real path agree.
 */
export function projectTrustKey(cwd: string): string {
	const resolved = resolvePath(cwd);
	try {
		return canonicalizePathStrict(resolved);
	} catch {
		// A workspace path the filesystem will not confirm must not be keyed by its raw
		// spelling: that is how a decision recorded for one directory leaks to another
		// that merely writes the same way. Returning the resolved-but-unconfirmed path
		// keeps the lookup total, and because no stored key can match a location the
		// kernel does not agree on, the effect is "ask again" rather than "inherit".
		return resolved;
	}
}

export function trustStoreWriteSequence(): number {
	return writeLog.sequence();
}

/** Called by the store after a write, with each update keyed as the store keys it. */
export function recordTrustStoreWrites(
	updates: readonly { readonly key: string; readonly decision: SavedDecision }[],
): void {
	writeLog.record(updates);
}

/**
 * The entry this realm saved after `since` that decides for a folder now, or `undefined` when none is known to. `keys` are
 * what the store looks at, in its order: the folder's own `projectTrustKey` and, in a linked worktree, its main checkout's.
 * `decidedAt` is the folder whose entry decided at `since` (`null`: nothing was saved); that entry hides whatever is saved
 * above or behind it. Without it (`undefined`: not known) the nearest entry this realm saved itself does so.
 */
export function decidingWriteSince(
	keys: readonly string[],
	since: number,
	decidedAt: string | null | undefined,
): { readonly path: string; readonly decision: SavedDecision } | undefined {
	if (since === writeLog.sequence()) return undefined;
	for (const key of keys) {
		for (const dir of foldersUpFrom(key)) {
			const write = writeLog.latest(dir);
			const saved = write !== undefined && write.decision !== null;
			if (write !== undefined && write.sequence > since) {
				if (saved) return { path: dir, decision: write.decision };
			} else if (decidedAt === undefined ? saved : dir === decidedAt) {
				return undefined;
			}
		}
	}
	return undefined;
}

/** Whether this realm saved anything but a yes, or removed an entry, at or above one of `keys` after `since`. */
export function trustTouchedSince(keys: readonly string[], since: number): boolean {
	if (since === writeLog.sequence()) return false;
	return keys.some((key) => {
		for (const dir of foldersUpFrom(key))
			if (writeLog.latest(dir)?.decision !== true && writtenSince(dir, since)) return true;
		return false;
	});
}

/** Whether this realm saved or removed the entry of the folder `path` itself after `since`. */
export function writtenSince(path: string, since: number): boolean {
	return (writeLog.latest(path)?.sequence ?? since) > since;
}

function* foldersUpFrom(key: string): Generator<string> {
	for (let dir = key; ; dir = dirname(dir)) {
		yield dir;
		if (dirname(dir) === dir) return;
	}
}
