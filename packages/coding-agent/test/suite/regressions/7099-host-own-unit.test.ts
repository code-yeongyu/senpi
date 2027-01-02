/**
 * senpi#7099: on Linux/systemd a host supervisor started by `host ensure` stayed in its caller's cgroup, so
 * stopping the caller's transient unit (a terminal's service, an ssh scope, a CI job) SIGTERMed the shared host.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { readHostStatus } from "../../../src/modes/rpc/host-status.ts";
import {
	callerScope,
	decideHostUnitPlacement,
	hostUnitFromCgroupTable,
	placedLaunch,
	probeHostUnitPlacement,
	userLingers,
} from "../../../src/modes/rpc/host-unit-placement.ts";
import { stopHost } from "../../../src/modes/rpc/host-stop.ts";
import { STOP_WAIT_BUDGET_MS } from "../../../src/modes/rpc/host-ensure-stop.ts";
import {
	endpointScratch,
	hostArgs,
	hostEnv,
	sweepEndpointScratches,
	trackSupervisor,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { hostLifecycleEntry } from "../../helpers/rpc-generation-support.ts";
import { processAlive, waitForPidGone } from "../../helpers/spawned-host-reaper.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";

const CALLER = join(import.meta.dirname, "..", "..", "fixtures", "host-unit-caller.ts");

async function userManagerReachable(): Promise<boolean> {
	if (process.platform !== "linux") return false;
	const state = await systemctl("is-system-running").catch(() => undefined);
	return (
		state !== undefined && (state.code === 0 || /^(degraded|starting|initializing|maintenance)$/u.test(state.stdout))
	);
}

function systemctl(...args: string[]): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("systemctl", ["--user", ...args], { stdio: ["ignore", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout: stdout.trim() }));
	});
}

async function unitProperty(unit: string, property: string): Promise<string> {
	return (await systemctl("show", "-p", property, "--value", unit)).stdout;
}

function closed(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => child.once("close", () => resolve()));
}

function firstLine(child: ChildProcess & { readonly stdout: Readable }, stderr: () => string): Promise<string> {
	return new Promise((resolve, reject) => {
		const lines = createInterface({ input: child.stdout });
		lines.once("line", (line) => {
			lines.close();
			resolve(line);
		});
		child.once("close", (code) => reject(new Error(`caller unit ended (${code}) before the host: ${stderr()}`)));
	});
}

const callerUnits: { unit: string; process: ChildProcess }[] = [];
const hostUnits: string[] = [];

afterEach(async () => {
	for (const { unit, process: caller } of callerUnits.splice(0)) {
		await systemctl("stop", unit);
		await closed(caller);
		expect(await unitProperty(unit, "ActiveState")).not.toBe("active");
	}
	await sweepEndpointScratches();
	for (const unit of hostUnits.splice(0)) expect(await unitProperty(unit, "ActiveState")).not.toBe("active");
});

describe("where a generation's supervisor is placed", () => {
	const launch = {
		command: "/usr/bin/bun",
		args: ["host-lifecycle.ts", "--socket", "/s/rpc.sock", "--owner-fd", "3"],
	};
	const linux = {
		platform: "linux" as const,
		userManager: true,
		systemdRun: "/usr/bin/systemd-run",
		scopeAccepted: true,
	};

	it("starts the supervisor in its own collected scope, execing the same argv, when the user manager answers", () => {
		const placement = decideHostUnitPlacement("0b0e", linux);
		expect(placement).toEqual({
			kind: "own_unit",
			unit: "senpi-host-0b0e.scope",
			systemdRun: "/usr/bin/systemd-run",
		});
		expect(placedLaunch(launch, placement)).toEqual({
			command: "/usr/bin/systemd-run",
			args: [
				"--user",
				"--scope",
				"--unit=senpi-host-0b0e.scope",
				"--collect",
				"--quiet",
				"--",
				...[launch.command, ...launch.args],
			],
		});
	});

	it.each([
		[{ ...linux, platform: "darwin" as const }, "not_linux"],
		[{ ...linux, platform: "win32" as const }, "not_linux"],
		[{ ...linux, userManager: false }, "no_user_manager"],
		[{ ...linux, systemdRun: undefined }, "no_systemd_run"],
		[{ ...linux, caller: "no_linger" as const, scopeAccepted: false }, "no_linger"],
		[{ ...linux, scopeAccepted: false }, "scope_refused"],
	])("keeps today's spawn without a usable manager (%o)", (probe, reason) => {
		const placement = decideHostUnitPlacement("0b0e", probe);
		expect(placement).toEqual({ kind: "caller_unit", reason });
		expect(placedLaunch(launch, placement)).toBe(launch);
	});

	it.each([
		[{ slice: "app-work.slice", memoryMax: "1572864000" }, ["--slice=app-work.slice", "-p", "MemoryMax=1572864000"]],
		[{ slice: "app-work.slice" }, ["--slice=app-work.slice"]],
		[{ memoryMax: "2000000000" }, ["-p", "MemoryMax=2000000000"]],
	] as const)("keeps the caller's limits on a new supervisor scope (%o)", (caller, flags) => {
		const placement = decideHostUnitPlacement("0b0e", { ...linux, caller });
		expect(placedLaunch(launch, placement).args).toEqual([
			"--user",
			"--scope",
			"--unit=senpi-host-0b0e.scope",
			"--collect",
			"--quiet",
			...flags,
			"--",
			launch.command,
			...launch.args,
		]);
	});

	it("does not look for a user manager without XDG_RUNTIME_DIR or off Linux", async () => {
		expect(await probeHostUnitPlacement({ PATH: "/usr/bin" }, "linux")).toEqual({
			platform: "linux",
			userManager: false,
			systemdRun: undefined,
			scopeAccepted: false,
		});
		expect(await probeHostUnitPlacement({ PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1" }, "darwin")).toEqual({
			platform: "darwin",
			userManager: false,
			systemdRun: undefined,
			scopeAccepted: false,
		});
	});

	it("takes the nearest slice and tightest limit, including ancestors above the user manager", async () => {
		const user = "/user.slice/user-1000.slice";
		const slice = `${user}/user@1000.service/app.slice/app-work.slice`;
		const group = `${slice}/caller.service`;
		const limits = new Map([
			[user, "2048\n"],
			[slice, "max\n"],
			[group, "4096\n"],
		]);
		const probes = {
			memoryMax: async (path: string) => limits.get(path),
			lingers: async () => {
				throw new Error("a managed caller must not query logind");
			},
		};
		expect(await callerScope(group, 1000, probes)).toEqual({ slice: "app-work.slice", memoryMax: "2048" });
		limits.clear();
		expect(await callerScope(group, 1000, probes)).toEqual({ slice: "app-work.slice" });
	});

	it.each(["/user.slice/user-1000.slice/session-3.scope", "/system.slice/server.service"])(
		"does not transfer a non-lingering caller to the user manager (%s)",
		async (group) => {
			const memoryMax = async () => undefined;
			expect(await callerScope(group, 1000, { memoryMax, lingers: async () => false })).toBe("no_linger");
			expect(await callerScope(group, 1000, { memoryMax, lingers: async () => true })).toEqual({});
		},
	);

	it("keeps the limit of a caller outside the user manager whose user lingers", async () => {
		const memoryMax = async (path: string) => (path === "/system.slice/server.service" ? "1572864000\n" : "max\n");
		expect(await callerScope("/system.slice/server.service", 1000, { memoryMax, lingers: async () => true })).toEqual(
			{
				memoryMax: "1572864000",
			},
		);
	});

	it.skipIf(process.platform === "win32").each([
		['[ "$*" = "show-user 1000 -p Linger --value" ] && echo no', false],
		["echo yes", true],
		["echo no; exit 1", true],
	])("takes only a clear answer of loginctl for a user who does not linger (%s)", async (script, lingers) => {
		const bin = await realpath(await mkdtemp(join(tmpdir(), "s7099-bin-")));
		onTestFinished(() => rm(bin, { recursive: true, force: true }));
		await writeFile(join(bin, "loginctl"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		expect(await userLingers(1000, { PATH: bin })).toBe(lingers);
	});

	it.skipIf(process.platform === "win32")(
		"keeps today's spawn when the manager answers but systemd-run refuses the transient scope",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "s7099-bin-")));
			try {
				await writeFile(join(bin, "systemctl"), "#!/bin/sh\necho running\n", { mode: 0o755 });
				await writeFile(
					join(bin, "systemd-run"),
					"#!/bin/sh\necho 'Failed to start transient scope unit: Access denied' >&2\nexit 1\n",
					{ mode: 0o755 },
				);

				const placement = decideHostUnitPlacement(
					"0b0e",
					await probeHostUnitPlacement({ PATH: bin, XDG_RUNTIME_DIR: bin }, "linux"),
				);

				expect(placement).toEqual({ kind: "caller_unit", reason: "scope_refused" });
				expect(placedLaunch(launch, placement)).toBe(launch);
			} finally {
				await rm(bin, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32").each([
		["accepts the option", "exit 0", { surviveOom: true }],
		["refuses the option", 'case "$*" in *OOMPolicy*) exit 1;; esac', {}],
	])("lets the host outlive a command killed for memory when the manager %s", async (_name, run, extra) => {
		const bin = await realpath(await mkdtemp(join(tmpdir(), "s7099-bin-")));
		onTestFinished(() => rm(bin, { recursive: true, force: true }));
		await writeFile(join(bin, "systemctl"), "#!/bin/sh\necho running\n", { mode: 0o755 });
		await writeFile(join(bin, "loginctl"), "#!/bin/sh\necho yes\n", { mode: 0o755 });
		await writeFile(join(bin, "systemd-run"), `#!/bin/sh\n${run}\n`, { mode: 0o755 });

		const placement = decideHostUnitPlacement(
			"0b0e",
			await probeHostUnitPlacement({ PATH: bin, XDG_RUNTIME_DIR: bin }, "linux"),
		);

		expect(placement).toMatchObject({ kind: "own_unit", ...extra });
		const args = placedLaunch(launch, placement).args;
		expect(args.includes("OOMPolicy=continue")).toBe("surviveOom" in extra);
	});

	it("names the unit a generation's cgroup belongs to and whether it is its own", () => {
		const terminal = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/term-4c3d.service\n";
		expect(hostUnitFromCgroupTable(terminal, "0b0e")).toEqual({
			cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/term-4c3d.service",
			name: "term-4c3d.service",
			own: false,
		});
		expect(hostUnitFromCgroupTable("0::/user.slice/u@1.service/app.slice/senpi-host-0b0e.scope\n", "0b0e")).toEqual({
			cgroup: "/user.slice/u@1.service/app.slice/senpi-host-0b0e.scope",
			name: "senpi-host-0b0e.scope",
			own: true,
		});
		expect(hostUnitFromCgroupTable("12:pids:/x\n1:name=systemd:/session-3.scope\n", "0b0e")?.name).toBe(
			"session-3.scope",
		);
		expect(hostUnitFromCgroupTable("0::/\n", "0b0e")).toEqual({ cgroup: "/", name: null, own: false });
	});
});

const reachable = await userManagerReachable();

describe.skipIf(!reachable)(
	"a host started from a caller inside a transient unit (needs a user systemd manager; skipped when `systemctl --user is-system-running` cannot reach one)",
	() => {
		it("outlives the caller's unit and still answers get_protocol_info", async () => {
			const qa = endpointScratch("u7099");
			const unit = `senpi-test-7099-${randomBytes(4).toString("hex")}.service`;
			const slice = `app-senpi${randomBytes(4).toString("hex")}.slice`;
			// systemd keeps the slice it made for the unit; this runs after the units in it were swept.
			onTestFinished(async () => {
				await systemctl("stop", slice);
			});
			const passed = ["PATH", "HOME", "LANG", "TMPDIR", "XDG_RUNTIME_DIR", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]
				.filter((name) => process.env[name] !== undefined)
				.map((name) => `--setenv=${name}=${process.env[name]}`);
			const input = {
				socket: qa.legacy,
				agentDir: qa.agentDir,
				entry: hostLifecycleEntry(),
				hostArgs: hostArgs(),
				env: hostEnv(qa),
			};
			const caller = spawn(
				"systemd-run",
				[
					"--user",
					`--unit=${unit}`,
					`--slice=${slice}`,
					"-p",
					"MemoryMax=1500M",
					"--collect",
					"--quiet",
					"--pipe",
					...passed,
					"--",
					process.execPath,
					CALLER,
					JSON.stringify(input),
				],
				{ stdio: ["pipe", "pipe", "pipe"] },
			);
			callerUnits.push({ unit, process: caller });
			let stderr = "";
			caller.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				stderr += chunk;
			});
			const { pid } = JSON.parse(await firstLine(caller, () => stderr)) as { pid: number };
			trackSupervisor(pid);

			const instanceId = (await probeSandboxHost(qa, { socket: qa.legacy, timeoutMs: 10_000 }))?.instanceId;
			if (instanceId === undefined) throw new Error("the ensured host did not answer get_protocol_info");
			const ownUnit = `senpi-host-${instanceId}.scope`;
			hostUnits.push(ownUnit);

			expect((await systemctl("stop", unit)).code).toBe(0);
			await closed(caller);

			expect(processAlive(pid)).toBe(true);
			const after = await probeSandboxHost(qa, { socket: qa.legacy, timeoutMs: 10_000 });
			expect(after?.instanceId).toBe(instanceId);
			expect(await unitProperty(ownUnit, "Slice")).toBe(slice);
			expect(await unitProperty(ownUnit, "MemoryMax")).toBe("1572864000");

			const status = await readHostStatus({ socket: qa.legacy, agentDir: qa.agentDir });
			const row = status.generations.find((generation) => generation.pid === pid);
			expect(row?.unit).toEqual({
				name: ownUnit,
				own: true,
				cgroup: expect.stringMatching(new RegExp(`/${ownUnit}$`, "u")),
			});

			const stopped = await stopHost({ socket: qa.legacy, agentDir: qa.agentDir });
			expect(stopped.action).toBe("stopped");
			expect(await waitForPidGone(pid, STOP_WAIT_BUDGET_MS)).toBe(true);
		});
	},
);
