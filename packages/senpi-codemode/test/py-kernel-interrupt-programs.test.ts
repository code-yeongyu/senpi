import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PythonKernel } from "../src/kernels/py/kernel.ts";
import { kernelProgramReader } from "../src/kernels/shared/kernel-programs.ts";
import { hasPython3, liveKernel, type ResultMessage, runCell } from "./py-kernel/fixtures.ts";
import { ProgramProbe } from "./py-kernel/program-probe.ts";

const CELL_BOUND_MS = 25_000;

describe.skipIf(process.platform === "win32" || !(await hasPython3()))("Python programs of an interrupted cell", () => {
	let kernel: PythonKernel;
	let probe: ProgramProbe;

	beforeEach(async () => {
		probe = await ProgramProbe.listen();
		kernel = await liveKernel();
		expect(await runCell(kernel, probe.prelude)).toMatchObject({ ok: true });
	});

	afterEach(async () => {
		await kernel.close();
		await probe.close();
	});

	function start(cellId: string, code: string): Promise<ResultMessage> {
		return kernel.run({ cellId, code, timeoutMs: CELL_BOUND_MS });
	}

	it("stops a shell pipeline and what it started, and keeps the kernel's variables", async () => {
		await runCell(kernel, "marker = 'kept'");
		const cell = start(
			"pipeline",
			"subprocess.run(shlex.join(program('left')) + ' | ' + shlex.join(program('right')), shell=True, capture_output=True)",
		);
		await Promise.all([probe.started("left"), probe.started("right")]);
		await probe.ask("left", "start grandchild");
		await probe.started("grandchild");

		const { stateRetained } = await kernel.interrupt("stop", "pipeline");

		expect(await cell).toMatchObject({ ok: false });
		await Promise.all(["left", "right", "grandchild"].map((name) => probe.exited(name)));
		expect(await stateRetained).toBe(true);
		expect(await runCell(kernel, "marker")).toMatchObject({ ok: true, valueRepr: "'kept'" });
	});

	it("leaves a program from an earlier cell running, with what it starts during the stopped cell", async () => {
		await runCell(kernel, "server = subprocess.Popen(program('server'))");
		await probe.started("server");
		const cell = start("stopped", "subprocess.run(program('mine'))");
		await probe.started("mine");
		await probe.ask("server", "start helper");
		await probe.started("helper");

		await kernel.interrupt("stop", "stopped");

		await cell;
		await probe.exited("mine");
		expect(await Promise.all([probe.ask("server"), probe.ask("helper")])).toEqual(["ok", "ok"]);
	});

	it("leaves a program running when the cell that started it finishes", async () => {
		await runCell(kernel, "kept = subprocess.Popen(program('kept'))");
		await probe.started("kept");
		expect(await runCell(kernel, "1 + 1")).toMatchObject({ ok: true });
		expect(await probe.ask("kept")).toBe("ok");
	});

	it("stops a child that moved to its own process group", async () => {
		const cell = start("moved", "subprocess.run(program('moved'), start_new_session=True)");
		await probe.started("moved");
		// subprocess.run kills only its direct child, so the program under it is what an interrupt can leave behind.
		await probe.ask("moved", "start below-moved");
		await probe.started("below-moved");

		await kernel.interrupt("stop", "moved");

		await cell;
		await Promise.all([probe.exited("moved"), probe.exited("below-moved")]);
	});

	it("stops a program the interrupted cell starts while it unwinds", async () => {
		const cell = start(
			"unwinding",
			"try:\n    subprocess.run(program('first'))\nfinally:\n    late = subprocess.Popen(program('late'))",
		);
		await probe.started("first");

		await kernel.interrupt("stop", "unwinding");

		await cell;
		expect(await runCell(kernel, "late.wait(timeout=10) < 0")).toMatchObject({ ok: true, valueRepr: "True" });
	});

	it("kills a program that ignores SIGTERM", async () => {
		const cell = start(
			"stubborn",
			"stubborn = subprocess.Popen(program('stubborn', 'ignore-term'))\nstubborn.wait()",
		);
		await probe.started("stubborn");

		await kernel.interrupt("stop", "stubborn");

		await cell;
		await probe.exited("stubborn");
	});

	/** Interrupts a cell whose program ignores SIGTERM and left the kernel's group, so only its SIGKILL ends it. */
	async function interruptStubborn(): Promise<number> {
		const cell = start(
			"stubborn",
			"stubborn = subprocess.Popen(program('stubborn', 'ignore-term'), start_new_session=True)\nstubborn.wait()",
		);
		const pid = await probe.started("stubborn");
		await kernel.interrupt("stop", "stubborn");
		await cell;
		return pid;
	}

	it("closes only after an interrupted cell's programs are gone, even when another cell ran since", async () => {
		const pid = await interruptStubborn();
		expect(await runCell(kernel, "1 + 1")).toMatchObject({ ok: true });

		await kernel.close();

		expect(kernelProgramReader()?.at(pid)).toBeUndefined();
	});

	it("resets only after an interrupted cell's programs are gone", async () => {
		const pid = await interruptStubborn();

		await kernel.reset();

		expect(kernelProgramReader()?.at(pid)).toBeUndefined();
	});
});
