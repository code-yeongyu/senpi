import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalManager } from "../manager.ts";
import { spawnCommandSession } from "./spawn.ts";

// senpi#7061: a gated command runs only once the barrier admits it; a refused launch never runs and its session is stopped.
describe.skipIf(process.platform === "win32")("spawnCommandSession behind a launch barrier", () => {
	const manager = new TerminalManager();
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "spawn-barrier-"));
	});
	afterEach(async () => {
		await manager.teardown();
		rmSync(dir, { recursive: true, force: true });
	});

	it("a refusal says so when the gated shell survived its stop", async () => {
		const stop = manager.stop.bind(manager);
		vi.spyOn(manager, "stop").mockImplementationOnce(async (id) => {
			await stop(id);
			return {
				kind: "still_running",
				warning: "its shell (process id 7) did not report an exit after a forced stop.",
			};
		});
		const refusal = new Error("launch refused");

		const spawned = spawnCommandSession(
			{
				manager,
				cwd: dir,
				defaultCols: 80,
				defaultRows: 24,
				getEnv: () => ({ ...process.env }),
				launchBarrier: { admit: () => Promise.reject(refusal) },
			},
			{ command: "true", cols: 80, rows: 24 },
		);

		await expect(spawned).rejects.toMatchObject({
			message: "launch refused: its shell (process id 7) did not report an exit after a forced stop.",
			cause: refusal,
		});
	});

	it("a refused launch stops the gated shell before the command runs", async () => {
		const marker = join(dir, "ran");
		let created: number | undefined;
		const spawned = spawnCommandSession(
			{
				manager,
				cwd: dir,
				defaultCols: 80,
				defaultRows: 24,
				getEnv: () => ({ ...process.env }),
				launchBarrier: {
					admit: async (session) => {
						created = session.pid;
						throw new Error("launch refused");
					},
				},
			},
			{ command: `touch '${marker}'`, cols: 80, rows: 24 },
		);

		await expect(spawned).rejects.toThrow("launch refused");
		expect(created).toBeTypeOf("number");
		expect(manager.list().map(({ runtime }) => runtime.exited)).toEqual([true]);
		expect(existsSync(marker)).toBe(false);
	});
});
