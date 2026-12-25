import { resolve } from "node:path";
import type { CwdVerdict, CwdVerdictCache } from "./cwd-verdict-cache.ts";
import type { GitOutcome } from "./scan-boundaries.ts";
import type { ScanDeadline } from "./scan-budget.ts";

export type ScanMode =
	| { readonly kind: "repository"; readonly prefix: string; readonly index: string | undefined }
	| { readonly kind: "plain" };

export type ModeSkipReason = "git_unavailable" | "over_budget" | "scan_failed";

export interface ScanModeOptions {
	readonly cwd: string;
	readonly deadline: ScanDeadline;
	readonly cached: CwdVerdict | undefined;
	readonly git: (args: readonly string[], deadline: ScanDeadline) => Promise<GitOutcome>;
	readonly cwdCache: CwdVerdictCache | undefined;
	readonly cacheConfigKey: string | undefined;
	readonly nearestGitRoot: () => string | null;
}

/** Decides repository or plain mode once, resolving the repository's own index path with the same rev-parse call. */
export async function resolveScanMode(options: ScanModeOptions): Promise<ScanMode | ModeSkipReason> {
	const { cached, cwd, cwdCache, cacheConfigKey, nearestGitRoot } = options;
	if (cached?.kind === "plain") return { kind: "plain" };
	if (cached?.kind === "repository") {
		if (cached.index !== undefined)
			return { kind: "repository", prefix: cached.prefix, index: cached.index ?? undefined };
		const gitRoot = nearestGitRoot();
		const located = await options.git(["rev-parse", "--git-path", "index"], options.deadline);
		if (located.kind === "over_budget") return "over_budget";
		const index = located.kind === "ok" ? pathLine(cwd, located.stdout, 0) : undefined;
		if (index !== undefined) {
			cwdCache?.set(
				cwd,
				{ kind: "repository", prefix: cached.prefix, gitRoot, index: index ?? null },
				cacheConfigKey,
			);
		}
		return { kind: "repository", prefix: cached.prefix, index };
	}
	const gitRoot = nearestGitRoot();
	const located = await options.git(
		["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "index"],
		options.deadline,
	);
	if (located.kind === "unavailable") return "git_unavailable";
	if (located.kind === "over_budget") return "over_budget";
	if (located.kind === "exit") {
		cwdCache?.set(cwd, { kind: "plain", gitRoot }, cacheConfigKey);
		return { kind: "plain" };
	}
	const prefix = located.stdout.split("\n")[1] ?? "";
	const index = pathLine(cwd, located.stdout, 2);
	if (prefix === "") {
		cwdCache?.set(
			cwd,
			{ kind: "repository", prefix, gitRoot, ...(index === undefined ? {} : { index }) },
			cacheConfigKey,
		);
		return { kind: "repository", prefix, index };
	}
	const ignored = await options.git(["check-ignore", "--quiet", "."], options.deadline);
	if (ignored.kind === "over_budget") return "over_budget";
	const resolved: ScanMode = ignored.kind === "ok" ? { kind: "plain" } : { kind: "repository", prefix, index };
	cwdCache?.set(
		cwd,
		resolved.kind === "plain"
			? { kind: "plain", gitRoot }
			: { kind: "repository", prefix: resolved.prefix, gitRoot, ...(index === undefined ? {} : { index }) },
		cacheConfigKey,
	);
	return resolved;
}

function pathLine(cwd: string, stdout: string, line: number): string | undefined {
	const value = stdout.split("\n")[line]?.trim();
	return value === undefined || value === "" ? undefined : resolve(cwd, value);
}
