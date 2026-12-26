import { describe, expect, it } from "vitest";
import { CellPrograms } from "../src/kernels/py/cell-programs.ts";
import type { KernelProgram, KernelProgramReader } from "../src/kernels/shared/kernel-programs.ts";

const KERNEL = 100;

class ProcessTable implements KernelProgramReader {
	readonly signals: string[] = [];
	readable = true;
	readonly #running = new Map<number, KernelProgram>();

	run(pid: number, ppid: number, startedAt = `start-${pid}`): void {
		this.#running.set(pid, { pid, ppid, startedAt });
	}

	exit(pid: number): void {
		this.#running.delete(pid);
		for (const child of [...this.#running.values()]) if (child.ppid === pid) this.run(child.pid, 1, child.startedAt);
	}

	under(): readonly KernelProgram[] | undefined {
		return this.readable ? [...this.#running.values()] : undefined;
	}

	at(pid: number): KernelProgram | undefined {
		return this.#running.get(pid);
	}

	readonly signal = (pid: number, signal: NodeJS.Signals): void => {
		this.signals.push(`${signal} ${pid}`);
		this.exit(pid);
	};
}

function pidsOf(programs: readonly KernelProgram[]): readonly number[] {
	return programs.map((program) => program.pid);
}

describe("CellPrograms", () => {
	it("does not signal a process that reused the pid of a program of the cell", async () => {
		const table = new ProcessTable();
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.run(201, KERNEL);
		table.run(202, KERNEL);
		const programs = cell.collect();
		table.exit(201);
		table.run(201, 1, "someone else's start");

		cell.stop(programs);
		await cell.stopped();

		expect(table.signals).toEqual(["SIGTERM 202"]);
	});

	it("takes a program for the cell's own when it reuses the pid of an earlier program", () => {
		const table = new ProcessTable();
		table.run(201, KERNEL, "earlier cell");
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.exit(201);
		table.run(201, KERNEL, "this cell");

		expect(pidsOf(cell.collect())).toEqual([201]);
	});

	it("spares an earlier program and everything under it", () => {
		const table = new ProcessTable();
		table.run(201, KERNEL);
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.run(301, 201);
		table.run(302, 301);
		table.run(401, KERNEL);
		table.run(402, 401);

		expect(pidsOf(cell.collect())).toEqual([401, 402]);
	});

	it("claims a program whose parent is gone only while no earlier program could have started it", () => {
		const orphan = (earlierRuns: boolean): readonly number[] => {
			const table = new ProcessTable();
			if (earlierRuns) table.run(201, KERNEL);
			const cell = new CellPrograms(KERNEL, table, table.signal);
			table.run(301, 1);
			return pidsOf(cell.collect());
		};

		expect(orphan(false)).toEqual([301]);
		expect(orphan(true)).toEqual([]);
	});

	it("spares a program whose parent is gone after the earlier program that started it exits", () => {
		const table = new ProcessTable();
		table.run(201, KERNEL);
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.run(301, 201);
		table.exit(201);

		expect(cell.collect()).toEqual([]);
	});

	it("still claims a child of a collected program after that program's parent is gone", () => {
		const table = new ProcessTable();
		table.run(201, KERNEL);
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.run(400, KERNEL);
		table.run(401, 400);
		cell.collect();
		table.exit(400);
		table.run(402, 401);

		expect(pidsOf(cell.collect())).toEqual([402]);
	});

	it("claims nothing when the programs could not be read as the cell began", () => {
		const table = new ProcessTable();
		table.readable = false;
		const cell = new CellPrograms(KERNEL, table, table.signal);
		table.readable = true;
		table.run(201, KERNEL);

		expect(cell.collect()).toEqual([]);
	});
});
