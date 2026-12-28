import type { Claim, FileOwnership, Owner } from "./ownership.ts";
import type { ClaimRelease, WrittenFilesChange, WrittenFilesSelectResult, WrittenFilesWindow } from "./window.ts";
import type { ScanDeadline } from "./scan-budget.ts";
import type { ChangedFile } from "./window.ts";

export interface TrackerWindowHost {
	readonly ready: Promise<void>;
	readonly owner: Owner;
	readonly ownership: FileOwnership;
	readonly workspacePath: (absolutePath: string) => string | undefined;
	readonly endClaim: (path: string, claim: Claim, reported: boolean) => void;
	readonly settle: (
		select: (changed: readonly ChangedFile[], deadline?: ScanDeadline) => Promise<WrittenFilesSelectResult>,
		recorded: ReadonlySet<string>,
	) => Promise<WrittenFilesChange>;
	readonly recordHooked: (absolutePath: string, still: () => boolean) => Promise<void>;
	readonly onClose: () => void;
}

export function createTrackerWindow(host: TrackerWindowHost): WrittenFilesWindow {
	const recorded = new Set<string>();
	const claimOf = (absolutePath: string) => {
		const path = host.workspacePath(absolutePath);
		const claim = path === undefined ? undefined : host.ownership.claimOf(path, host.owner);
		return claim === undefined || path === undefined ? undefined : { path, claim };
	};
	const release = (keepStarted: boolean) => {
		for (const [path, claim] of host.ownership.claimsOf(host.owner)) {
			if (!(keepStarted && claim.started)) host.endClaim(path, claim, false);
		}
	};
	const releaseFile = (absolutePath: string, reported: boolean): ClaimRelease => {
		const owned = claimOf(absolutePath);
		if (owned === undefined) return "released";
		const ceded = owned.claim.contested;
		host.endClaim(owned.path, owned.claim, reported && !ceded);
		return ceded ? "ceded" : "released";
	};
	return {
		ready: host.ready,
		recordWrite: (absolutePath) => {
			if (!host.owner.closed) recorded.add(absolutePath);
		},
		settle: (select) => host.settle(select, recorded),
		start: (absolutePath) => {
			const owned = claimOf(absolutePath);
			if (owned === undefined || host.owner.closed) return "refused";
			if (owned.claim.contested) {
				host.endClaim(owned.path, owned.claim, false);
				return "ceded";
			}
			owned.claim.started = true;
			return "started";
		},
		hooked: async (absolutePath) => {
			const claim = claimOf(absolutePath)?.claim;
			try {
				await host.recordHooked(absolutePath, () => claim?.contested !== true);
			} finally {
				releaseFile(absolutePath, true);
			}
		},
		skipped: (absolutePath) => releaseFile(absolutePath, false),
		failed: (absolutePath) => releaseFile(absolutePath, true),
		release: () => release(false),
		close: () => {
			if (host.owner.closed) return;
			host.owner.closed = true;
			release(true);
			host.onClose();
		},
	};
}
