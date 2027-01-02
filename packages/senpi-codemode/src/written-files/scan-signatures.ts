import { join } from "node:path";
import type { FileSignature } from "./scan-boundaries.ts";
import type { ScanDeadline } from "./scan-budget.ts";
import { isSourcePath, SOURCE_FILE_MAX_BYTES } from "./source-file.ts";
import type { ScanFs } from "./workspace-fs.ts";
import type { WorkspaceScan } from "./workspace-scan.ts";

const STAT_BATCH = 64;

export interface SignatureScope {
	readonly cwd: string;
	readonly exclude: readonly string[];
	readonly artifactsPrefix: string | undefined;
	readonly pathLimit: number;
}

export async function scanSignatures(
	paths: readonly string[],
	head: string | undefined,
	tracked: ReadonlySet<string>,
	deadline: ScanDeadline,
	scanFs: ScanFs,
	scope: SignatureScope,
): Promise<WorkspaceScan> {
	const candidates = [...new Set(paths)].filter(
		(path) =>
			isSourcePath(path, scope.exclude) &&
			(scope.artifactsPrefix === undefined || !path.startsWith(scope.artifactsPrefix)),
	);
	if (candidates.length > scope.pathLimit) return { kind: "skipped", reason: "over_budget" };
	const files = new Map<string, FileSignature>();
	for (let start = 0; start < candidates.length; start += STAT_BATCH) {
		if (deadline.expired()) return { kind: "skipped", reason: "over_budget" };
		const batch = candidates.slice(start, start + STAT_BATCH);
		const batchResult = await deadline.race(Promise.all(batch.map((path) => scanFs.stat(join(scope.cwd, path)))));
		if (batchResult.kind === "timeout") return { kind: "skipped", reason: "over_budget" };
		batch.forEach((path, index) => {
			const signature = batchResult.value[index];
			if (signature !== undefined && signature.size <= SOURCE_FILE_MAX_BYTES) files.set(path, signature);
		});
	}
	return { kind: "files", files, head, tracked: new Set([...tracked].filter((path) => files.has(path))) };
}
