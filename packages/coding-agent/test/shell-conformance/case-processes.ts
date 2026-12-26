import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	listWindowsProcessRowsSync,
	type WindowsProcessRow,
	windowsTreeKillArgs,
	windowsTreeKillPlan,
} from "@earendil-works/pi-agent-core/node";

/** What a case needs from the machine; tests replace the clock, the process table and the Windows programs. */
export type ProcessHost = {
	readonly platform: NodeJS.Platform;
	readonly spawn: typeof spawn;
	now(): number;
	/** Calls `fire` after `ms` unless the returned function is called first. */
	after(ms: number, fire: () => void): () => void;
	list(timeoutMs: number): readonly WindowsProcessRow[] | undefined;
	taskkill(args: readonly string[]): void;
};
export const systemHost: ProcessHost = {
	platform: process.platform,
	spawn,
	now: Date.now,
	after(ms, fire) {
		const timer = setTimeout(fire, ms);
		return () => clearTimeout(timer);
	},
	list: listWindowsProcessRowsSync,
	taskkill: (args) => execFileSync("taskkill.exe", args, { timeout: 4000, stdio: "pipe" }),
};

export type CaseShell = {
	readonly pid: number;
	readonly startedAt: number;
	exited(): boolean;
	/** Ends the shell itself; on POSIX its whole process group. */
	kill(): void;
};
const cleanupListingMs = 4000;
export const deadlineMs = 15_000;
const describeRow = (row: WindowsProcessRow) =>
	`${row.name}(pid ${row.pid}, parent ${row.parentPid}, created ${row.createdAt})`;

function treeOf(rows: readonly WindowsProcessRow[], shell: CaseShell): WindowsProcessRow[] {
	const { pid, startedAt } = shell;
	const gone = shell.exited() || !rows.some((row) => row.pid === pid);
	// Windows keeps a child's parent pid after the parent exits, so an exited shell still anchors what it started. The
	// anchor is 16 ms early because Windows stamps creation times with its coarser tick clock.
	const anchor = { pid, parentPid: 0, createdAt: BigInt(startedAt - 16 + 11_644_473_600_000) * 10_000n, name: "" };
	const known = gone ? [...rows.filter((row) => row.pid !== pid), anchor] : rows;
	const plan = windowsTreeKillPlan(known, pid, process.pid);
	assert.deepEqual(plan.refused, []);
	return rows.filter((row) => plan.kill.includes(row.pid) && !(gone && row.pid === pid));
}

/** The processes one case started. Every listing is timed, so a failed case shows where its time went. */
export class CaseProcesses {
	readonly #host: ProcessHost;
	readonly #startedAt: number;
	readonly #deadlineAt: number;
	readonly #shells: CaseShell[] = [];
	readonly #listings: string[] = [];
	readonly #notes: string[] = [];

	constructor(host: ProcessHost, startedAt: number) {
		this.#host = host;
		this.#startedAt = startedAt;
		this.#deadlineAt = startedAt + deadlineMs;
	}

	remaining(): number {
		return Math.max(0, this.#deadlineAt - this.#host.now());
	}

	add(shell: CaseShell): CaseShell {
		this.#shells.push(shell);
		return shell;
	}

	tree(shell: CaseShell): WindowsProcessRow[] {
		return treeOf(this.#list(this.remaining()), shell);
	}

	/** Lists until the shell has `count` descendants called `name` or the case deadline passes. */
	waitFor(shell: CaseShell, name: string, count: number) {
		const named = (rows: readonly WindowsProcessRow[]) => rows.filter((row) => row.name.toLowerCase() === name);
		for (;;) {
			const rows = this.#list(this.remaining());
			const tree = treeOf(rows, shell);
			const found = named(tree).length;
			if (found >= count) return { rows, tree };
			if (this.remaining() === 0)
				throw new Error(
					`found ${found} of ${count} ${name} by the case deadline; tree: ${tree.map(describeRow).join(", ") || "empty"}; ` +
						`every ${name}: ${named(rows).map(describeRow).join(", ") || "none"}`,
				);
		}
	}

	/** A kill can fail because a process ended first, so only the listing after it decides whether it worked. */
	kill(args: readonly string[]): void {
		const sent = `taskkill ${args.join(" ")} at ${this.#host.now() - this.#startedAt} ms`;
		try {
			this.#host.taskkill(args);
			this.#notes.push(`${sent}: ok`);
		} catch (error) {
			this.#notes.push(`${sent}: ${error}`);
		}
	}

	assertGone(before: readonly WindowsProcessRow[], limit = this.remaining()): void {
		const alive = this.#list(limit).filter((row) =>
			before.some((old) => old.pid === row.pid && old.createdAt === row.createdAt),
		);
		if (alive.length > 0) throw new Error(`still running after the kill: ${alive.map(describeRow).join(", ")}`);
	}

	/** Ends every tree this case started, also one whose shell has already exited. */
	end(): void {
		if (this.#host.platform !== "win32") {
			for (const shell of this.#shells) shell.kill();
			return;
		}
		if (this.#shells.length === 0) return;
		try {
			const rows = this.#list(cleanupListingMs);
			const left = this.#shells.flatMap((shell) => treeOf(rows, shell));
			if (left.length === 0) return;
			this.#notes.push(`left when the case ended: ${left.map(describeRow).join(", ")}`);
			this.kill(["/F", ...left.flatMap((row) => ["/PID", String(row.pid)])]);
			this.assertGone(left, cleanupListingMs);
		} catch (error) {
			for (const shell of this.#shells) if (!shell.exited()) this.kill(windowsTreeKillArgs(shell.pid, undefined));
			throw error;
		} finally {
			for (const shell of this.#shells) shell.kill();
		}
	}

	report(): string {
		const listings = `${this.#listings.length} process listings${this.#listings.length ? `: ${this.#listings.join(", ")}` : ""}`;
		return [listings, ...this.#notes].join("\n");
	}

	#list(limit: number): readonly WindowsProcessRow[] {
		const started = this.#host.now();
		const rows = this.#host.list(Math.max(1, limit));
		const took = `${this.#host.now() - started} ms`;
		this.#listings.push(rows ? took : `${took} (failed)`);
		if (!rows) throw new Error(`Windows process listing failed after ${took} of ${limit} ms`);
		return rows;
	}
}
