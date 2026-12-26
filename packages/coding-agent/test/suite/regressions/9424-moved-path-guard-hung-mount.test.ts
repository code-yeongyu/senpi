import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// code-yeongyu/senpi#9424: a lookup on a mount that never answers keeps a file thread for good, and the process has four.
// The guard refuses what it cannot check, so if it lost them all, one dead mount would refuse every later call.
const fixture = fileURLToPath(new URL("../fixtures/moved-path-guard-hung-mount-child.ts", import.meta.url));

interface Call {
	blocked: boolean;
	reason: string;
	ms: number;
}
interface Outcome {
	calls: Call[];
	local: Call;
	reads: boolean;
	gone: boolean;
}

describe.skipIf(process.platform === "win32")("moved-path-guard while a mount hangs (#9424)", () => {
	const scratches: string[] = [];
	afterEach(() => {
		for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true });
	});

	const childEnv = (scratch: string) => ({
		...process.env,
		SENPI_CODING_AGENT_DIR: join(scratch, "agent"),
		// Node's own default, so the machine's settings cannot hide a lost thread.
		UV_THREADPOOL_SIZE: "4",
	});
	const newScratch = (): string => {
		const scratch = mkdtempSync(join(tmpdir(), "senpi-guard-hung-"));
		scratches.push(scratch);
		return scratch;
	};
	function parse<T>(child: SpawnSyncReturns<string>): T {
		expect(child.stdout, child.stderr).not.toBe("");
		return JSON.parse(child.stdout) as T;
	}
	function play<T>(scenario: string): T {
		const scratch = newScratch();
		return parse<T>(
			spawnSync(process.execPath, ["--import", "tsx", fixture, scenario, scratch], {
				encoding: "utf8",
				env: childEnv(scratch),
				timeout: 28_000,
			}),
		);
	}

	it("answers a local call and reads files after five calls that hang", () => {
		const { calls, local, reads, gone } = play<Outcome>("five-hung-calls");

		for (const call of calls)
			expect(call).toMatchObject({ blocked: true, reason: expect.stringContaining("/HUNG/") });
		expect(local).toMatchObject({ blocked: false });
		expect(local.ms).toBeLessThan(2000);
		expect(reads).toBe(true);
		expect(gone).toBe(true);
	});

	it("answers a local call that runs at the same time as two that hang", () => {
		const { calls, local, reads, gone } = play<Outcome>("at-once");

		expect(calls.map((call) => call.blocked)).toEqual([true, true, false]);
		expect(local.blocked).toBe(false);
		expect(reads).toBe(true);
		expect(gone).toBe(true);
	});

	it("answers local calls in four workers that each have a hang, and the second call of a fifth", () => {
		const { hanging, fresh } = play<{ hanging: Outcome[]; fresh: { first: Call; local: Call } }>("workers");

		for (const { calls, local } of hanging) {
			expect(calls[0]?.blocked).toBe(true);
			expect(local.blocked).toBe(false);
		}
		expect(fresh.local.blocked).toBe(false);
	});

	it.each(["answers-again", "slow-mount"])("asks the mount again once it answers (%s)", (scenario) => {
		const { calls, again, local, gone } = play<Outcome & { again: Call }>(scenario);

		for (const call of calls) expect(call.blocked).toBe(true);
		expect(again).toMatchObject({ blocked: false });
		expect(local.blocked).toBe(false);
		expect(gone).toBe(true);
	});

	// A real mount, where a killed helper can stay in the kernel. Mounting needs root: a user namespace where the machine
	// allows one, or sudo when SENPI_TEST_SUDO_MOUNT=1 asks for it.
	const asRoot = process.env.SENPI_TEST_SUDO_MOUNT === "1" ? ["sudo", "-n", "-E"] : [];
	const unshare = [
		...asRoot,
		"unshare",
		...(asRoot.length > 0 ? [] : ["-Ur"]),
		"-m",
		"--pid",
		"--fork",
		"--kill-child",
	];
	const canMount =
		process.platform === "linux" &&
		existsSync("/dev/fuse") &&
		spawnSync(unshare[0] ?? "", [...unshare.slice(1), "python3", "-c", "import os; os.open('/dev/fuse', os.O_RDWR)"])
			.status === 0;
	it.runIf(canMount).each(["no-server", "silent"])("loses one lookup to a real dead mount (%s)", (kind) => {
		const scratch = newScratch();
		const mount = join(scratch, "mount");
		const [uid, gid] = asRoot.length > 0 ? [process.getuid?.(), process.getgid?.()] : [0, 0];
		const run = [process.execPath, "--import", "tsx", fixture, "dead-mount", scratch, mount];
		const script = fileURLToPath(new URL("../fixtures/dead-mount.py", import.meta.url));
		const { calls, local, reads, stuck } = parse<Outcome & { stuck: number }>(
			spawnSync(
				unshare[0] ?? "",
				[...unshare.slice(1), "python3", script, kind, mount, String(uid), String(gid), ...run],
				{
					encoding: "utf8",
					env: childEnv(scratch),
					timeout: 28_000,
				},
			),
		);

		for (const call of calls) expect(call.blocked).toBe(true);
		for (const call of calls.slice(1)) expect(call.reason).toContain(`the file system at ${mount} does not answer`);
		expect(local.blocked).toBe(false);
		expect(reads).toBe(true);
		expect(stuck).toBeLessThanOrEqual(1);
	});

	it("refuses with the reason when the helper cannot start", () => {
		const { local } = play<Outcome>("helper-missing");

		expect(local.blocked).toBe(true);
		expect(local.reason).toContain("the lookup helper could not be started");
	});

	it("checks 287 local paths without starting a process", () => {
		const { local, started } = play<{ local: Call; started: number }>("no-hang");

		expect(local.blocked).toBe(false);
		expect(started).toBe(0);
	});
});
