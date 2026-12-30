import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EvalDetachedCellNotification } from "../tool/detached-cell-contract.ts";
import type { EvalLanguage } from "../tool/types.ts";
import { writeLedger } from "./kernel-globals-ledger.ts";

/** A detached cell whose end the session has not been told yet. */
export interface OwedCell {
	readonly cellId: string;
	readonly language: EvalLanguage;
	readonly summary?: string;
}

/**
 * The detached cells whose end is still owed to the session, kept in its artifacts directory. A cell leaves the file
 * once its notice went out, or once it ended with none to give (a full stop). A process that dies leaves them there, so
 * the next opening of the session can say what became of them (senpi#10052). Like the kernels' globals ledger it is a
 * diagnostic: a file that cannot be read or written costs the notice, nothing else.
 */
export class DetachedCellLedger {
	readonly #path: string | undefined;
	readonly #owed = new Map<string, OwedCell>();
	#inherited: readonly OwedCell[];
	#writes: Promise<void> = Promise.resolve();

	private constructor(path: string | undefined, inherited: readonly OwedCell[]) {
		this.#path = path;
		this.#inherited = inherited;
	}

	/** `artifactsDir` is undefined for a session without a file: nothing can open it again. */
	static async open(artifactsDir: string | undefined): Promise<DetachedCellLedger> {
		if (artifactsDir === undefined) return new DetachedCellLedger(undefined, []);
		const path = join(artifactsDir, "kernels", "detached-cells.json");
		return new DetachedCellLedger(path, await readOwed(path));
	}

	/** Cells an earlier process of this session left without an end. They stay in the file until {@link settleInherited}. */
	get inherited(): readonly OwedCell[] {
		return this.#inherited;
	}

	settleInherited(): void {
		if (this.#inherited.length === 0) return;
		this.#inherited = [];
		this.#write();
	}

	add(cell: OwedCell): void {
		this.#owed.set(cell.cellId, cell);
		this.#write();
	}

	settle(cellId: string): void {
		if (this.#owed.delete(cellId)) this.#write();
	}

	flush(): Promise<void> {
		return this.#writes;
	}

	#write(): void {
		const path = this.#path;
		if (path === undefined) return;
		const text = JSON.stringify({ cells: [...this.#inherited, ...this.#owed.values()] });
		this.#writes = this.#writes.then(() => writeLedger(path, text)).catch(() => undefined);
	}
}

export function lostCellNotification(cell: OwedCell): EvalDetachedCellNotification {
	const what = cell.summary ? ` ("${cell.summary}")` : "";
	return {
		cellId: cell.cellId,
		content: [
			`<system-reminder>Detached eval cell ${cell.cellId} (${cell.language})${what} was still running when the process that held this session ended without closing it.`,
			"Its result is unknown. Part of its work may be done, and a program it started may still be running. Check what it did before you repeat anything that writes or sends.</system-reminder>",
		].join("\n"),
	};
}

async function readOwed(path: string): Promise<readonly OwedCell[]> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null || !("cells" in parsed) || !Array.isArray(parsed.cells)) return [];
	return parsed.cells.filter(isOwedCell);
}

function isOwedCell(value: unknown): value is OwedCell {
	if (typeof value !== "object" || value === null) return false;
	const { cellId, language, summary } = value as Record<string, unknown>;
	return (
		typeof cellId === "string" &&
		(language === "js" || language === "py" || language === "rb" || language === "jl") &&
		(summary === undefined || typeof summary === "string")
	);
}
