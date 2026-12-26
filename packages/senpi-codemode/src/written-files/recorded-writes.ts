import { join } from "node:path";
import type { FileOwnership, Owner } from "./ownership.ts";
import type { ScanDeadline } from "./scan-budget.ts";
import { type FileSignature, sameSignature } from "./scan-boundaries.ts";
import { SOURCE_FILE_MAX_BYTES } from "./source-file.ts";
import {
	type ChangedFile,
	isSelectionOverBudget,
	withoutCeded,
	type WrittenFilesChange,
	type WrittenFilesSelectResult,
} from "./window.ts";
import type { ScanFs } from "./workspace-fs.ts";

export interface RecordedWritesContext {
	readonly cwd: string;
	readonly ownership: FileOwnership;
	readonly hooked: Map<string, FileSignature>;
	readonly stat: ScanFs["stat"];
	readonly workspacePath: (absolutePath: string) => string | undefined;
}

async function collectRecordedWrites(
	ctx: RecordedWritesContext,
	recorded: ReadonlySet<string>,
	taken: ReadonlySet<string>,
	files: ChangedFile[],
	signatures: Map<string, FileSignature>,
	deadline?: ScanDeadline,
): Promise<boolean> {
	const seen = new Set(files.map((file) => file.path));
	for (const rawPath of recorded) {
		if (deadline?.expired()) return false;
		const path = ctx.workspacePath(rawPath);
		if (path === undefined || seen.has(path)) continue;
		if (ctx.ownership.owned(path) || taken.has(path)) continue;
		const absolutePath = join(ctx.cwd, path);
		const statWork = ctx.stat(absolutePath);
		let current: FileSignature | undefined;
		if (deadline === undefined) {
			current = await statWork;
		} else {
			const raced = await deadline.race(statWork);
			if (raced.kind === "timeout") return false;
			current = raced.value;
		}
		if (current === undefined || current.size > SOURCE_FILE_MAX_BYTES) continue;
		const hooked = ctx.hooked.get(path);
		if (hooked !== undefined) {
			ctx.hooked.delete(path);
			if (sameSignature(hooked, current)) continue;
		}
		seen.add(path);
		signatures.set(path, current);
		files.push({ path, absolutePath });
	}
	return true;
}

export async function settleRecordedWrites(
	ctx: RecordedWritesContext,
	owner: Owner,
	select: (changed: readonly ChangedFile[], deadline?: ScanDeadline) => Promise<WrittenFilesSelectResult>,
	taken: ReadonlySet<string>,
	recorded: ReadonlySet<string>,
	deadline?: ScanDeadline,
	disabled = false,
): Promise<WrittenFilesChange> {
	const files: ChangedFile[] = [];
	const signatures = new Map<string, FileSignature>();
	const withinBudget = await collectRecordedWrites(ctx, recorded, taken, files, signatures, deadline);
	if (!withinBudget) return { kind: "unchecked", reason: "over_budget", disabled };
	files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	const selected = await select(files, deadline);
	if (isSelectionOverBudget(selected)) return { kind: "unchecked", reason: "over_budget", disabled };
	const ceded = selected.listed.filter((file) => taken.has(file.path) || ctx.ownership.owned(file.path));
	const selection = withoutCeded(selected, ceded);
	if (selection.hooks && !owner.closed) {
		for (const file of selection.listed) {
			const advanced = signatures.get(file.path);
			if (advanced === undefined) continue;
			ctx.ownership.claim(file.path, { owner, started: false, contested: false, before: undefined, advanced });
		}
	}
	return { kind: "changed", selection };
}
