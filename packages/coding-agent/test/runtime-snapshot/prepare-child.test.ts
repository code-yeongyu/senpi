import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_STARTUP_EVENTS_ENV } from "../../src/modes/rpc/host-identity-env.ts";
import { prepareRuntimeSnapshot } from "../../src/runtime-snapshot/enter.ts";
import {
	type PrepareChildOutcome,
	prepareInChild,
	RUNTIME_PREPARE_CHILD_ENV,
	runPrepareChild,
} from "../../src/runtime-snapshot/prepare-child.ts";
import { createFakeInstall, type FakeInstall } from "./fake-install.ts";

const PREPARE_CHILD_MODULE = fileURLToPath(new URL("../../src/runtime-snapshot/prepare-child.ts", import.meta.url));
const bunAvailable = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
const posix = process.platform !== "win32";

/**
 * Stands in for the bundle's CLI entry. It reports what the prepare child sees to the test's socket, then exits 0,
 * exits 3 or keeps running, as PROBE_MODE says. CommonJS, so Node and Bun both run it from a package without "type".
 */
const PROBE_SOURCE = `const { fstatSync, statSync } = require("node:fs");
const { connect } = require("node:net");
const nullDevice = process.platform === "win32" ? undefined : statSync("/dev/null").rdev;
const report = {
	entry: __filename,
	args: process.argv.slice(2),
	marker: process.env.${RUNTIME_PREPARE_CHILD_ENV} ?? null,
	offline: process.env.PI_OFFLINE ?? null,
	token: process.env.OSC7577_TOKEN ?? null,
	startup: process.env.${HOST_STARTUP_EVENTS_ENV} ?? null,
	nullStdio: [0, 1, 2].map((fd) => nullDevice !== undefined && fstatSync(fd).rdev === nullDevice),
};
const socket = connect(Number(process.env.PROBE_PORT), "127.0.0.1", () => {
	socket.write(JSON.stringify(report) + "\\n", () => {
		if (process.env.PROBE_MODE === "hang") return;
		socket.end(() => process.exit(process.env.PROBE_MODE === "fail" ? 3 : 0));
	});
});
`;

interface ProbeReport {
	readonly entry: string;
	readonly args: readonly string[];
	readonly marker: string | null;
	readonly offline: string | null;
	readonly token: string | null;
	readonly startup: string | null;
	readonly nullStdio: readonly boolean[];
}

interface ProbeConnection {
	readonly report: ProbeReport;
	/** Settles when the probe's process is gone: the kernel closes its socket then. */
	readonly ended: Promise<void>;
}

function rejectAfter(ms: number, message: string): Promise<never> {
	return new Promise((_resolve, reject) => {
		setTimeout(() => reject(new Error(message)), ms).unref();
	});
}

describe("first launch of a build prepares in a child", () => {
	const installs: FakeInstall[] = [];
	const tempDirs: string[] = [];
	const sockets = new Set<Socket>();
	let server: Server;

	function install(): FakeInstall {
		const created = createFakeInstall();
		installs.push(created);
		return created;
	}

	function installWithProbeEntry(mode: "exit" | "fail" | "hang"): FakeInstall {
		const created = install();
		writeFileSync(created.entryPath, PROBE_SOURCE);
		vi.stubEnv("PROBE_MODE", mode);
		return created;
	}

	function acceptProbe(): Promise<ProbeConnection> {
		return new Promise((resolve) => {
			server.once("connection", (socket: Socket) => {
				const ended = new Promise<void>((settle) => socket.once("close", () => settle()));
				let text = "";
				socket.setEncoding("utf8");
				socket.on("data", (chunk: string) => {
					text += chunk;
					const newline = text.indexOf("\n");
					if (newline >= 0) resolve({ report: JSON.parse(text.slice(0, newline)) as ProbeReport, ended });
				});
			});
		});
	}

	beforeEach(async () => {
		server = createServer((socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		vi.stubEnv("PROBE_PORT", String((server.address() as AddressInfo).port));
	});

	afterEach(async () => {
		for (const socket of sockets) socket.destroy();
		server.close();
		await once(server, "close");
		while (installs.length) installs.pop()?.cleanup();
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("runs the step once, under the build lock, with the entry of the snapshot this launch built", async () => {
		// Given
		const fake = install();
		const steps: { entryPath: string; built: boolean; locked: boolean }[] = [];
		// When
		const decision = await prepareRuntimeSnapshot(
			fake.entryPath,
			fake.packageDir,
			fake.agentDir,
			async (entryPath) => {
				const runtimeRoot = join(fake.agentDir, "runtime");
				steps.push({
					entryPath,
					built: existsSync(entryPath),
					locked: readdirSync(runtimeRoot).some((name) => name.startsWith(".build-")),
				});
			},
		);
		// Then
		if (decision.kind !== "hand-off") throw new Error(`expected a hand-off, got ${decision.kind}`);
		expect(steps).toEqual([{ entryPath: fileURLToPath(decision.entryUrl), built: true, locked: true }]);
	});

	it("never runs the step on a later launch of the build or inside the snapshot, where its child runs", async () => {
		// Given
		const fake = install();
		const first = await prepareRuntimeSnapshot(fake.entryPath, fake.packageDir, fake.agentDir, async () => {});
		if (first.kind !== "hand-off") throw new Error(`expected a hand-off, got ${first.kind}`);
		const step = vi.fn(async () => {});
		// When
		const later = await prepareRuntimeSnapshot(fake.entryPath, fake.packageDir, fake.agentDir, step);
		const inside = await prepareRuntimeSnapshot(
			fileURLToPath(first.entryUrl),
			first.snapshotDir,
			fake.agentDir,
			step,
		);
		// Then
		expect(step).not.toHaveBeenCalled();
		expect(later).toEqual(first);
		expect(inside).toEqual({ kind: "run-here" });
	});

	it("gives a prepare child or Bun runtime no child-prepare step while preserving the Node path (#9215)", () => {
		expect(prepareInChild(["-p", "hi"], { [RUNTIME_PREPARE_CHILD_ENV]: "1" }, {})).toBeUndefined();
		expect(prepareInChild(["-p", "hi"], {}, {})).toBeTypeOf("function");
		expect(prepareInChild(["-p", "hi"], {}, { bun: "1.5.0" })).toBeUndefined();
	});

	it.skipIf(!bunAvailable)(
		"under real Bun, skips serialized child preparation and flushes compile cache on disk before exit (#9215)",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-bun-prepare-9215-"));
			tempDirs.push(dir);
			const cacheDir = join(dir, "ncc");
			const payload = join(dir, "payload.mjs");
			const probe = join(dir, "probe.mjs");
			const compileCacheModule = fileURLToPath(new URL("../../src/compile-cache.ts", import.meta.url));
			writeFileSync(payload, `export const marker = ${JSON.stringify("x".repeat(4096))}.length;\n`);
			writeFileSync(
				probe,
				`import { readdirSync } from "node:fs";
import { enableStartupCompileCache, flushStartupCompileCache } from ${JSON.stringify(pathToFileURL(compileCacheModule).href)};
import { prepareInChild } from ${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)};
const enabled = await enableStartupCompileCache();
const step = prepareInChild(["-p", "hi"], {});
await import(${JSON.stringify(pathToFileURL(payload).href)});
flushStartupCompileCache();
const cacheFiles = readdirSync(process.env.TEST_CACHE_DIR, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
console.log(JSON.stringify({ enabled, hasStep: step !== undefined, cacheFiles }));
`,
			);
			const result = spawnSync("bun", [probe, "-p", "hi"], {
				encoding: "utf8",
				env: {
					...process.env,
					NODE_DISABLE_COMPILE_CACHE: undefined,
					NODE_COMPILE_CACHE: cacheDir,
					TEST_CACHE_DIR: cacheDir,
				},
			});
			expect(result.status, result.stderr).toBe(0);
			const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as {
				enabled: boolean;
				hasStep: boolean;
				cacheFiles: number;
			};
			expect(report.enabled).toBe(true);
			expect(report.hasStep).toBe(false);
			expect(report.cacheFiles).toBeGreaterThan(0);
		},
	);

	it.skipIf(!posix)(
		"runs the snapshot's own entry with the launch's arguments, offline, on null stdio, without the token or a coordinated start",
		async () => {
			// Given
			const fake = installWithProbeEntry("exit");
			vi.stubEnv("OSC7577_TOKEN", "resume-token");
			vi.stubEnv(HOST_STARTUP_EVENTS_ENV, '{"binding":"b"}');
			const probe = acceptProbe();
			const outcomes: PrepareChildOutcome[] = [];
			// When
			const decision = await prepareRuntimeSnapshot(
				fake.entryPath,
				fake.packageDir,
				fake.agentDir,
				async (entry) => {
					outcomes.push(await runPrepareChild(entry, ["--session", "s-1", "-p", "hi"]));
				},
			);
			// Then
			if (decision.kind !== "hand-off") throw new Error(`expected a hand-off, got ${decision.kind}`);
			expect(outcomes).toEqual(["prepared"]);
			expect((await probe).report).toEqual({
				entry: realpathSync(fileURLToPath(decision.entryUrl)),
				args: ["--session", "s-1", "-p", "hi"],
				marker: "1",
				offline: "1",
				token: null,
				startup: null,
				nullStdio: [true, true, true],
			});
			expect(process.env.OSC7577_TOKEN).toBe("resume-token");
		},
	);

	it.each([
		{ mode: "fail", timeoutMs: 30_000, outcome: "failed" },
		{ mode: "hang", timeoutMs: 200, outcome: "timed-out" },
	] as const)("hands off as before when the prepare child ends $outcome", async ({ mode, timeoutMs, outcome }) => {
		// Given
		const fake = installWithProbeEntry(mode);
		const outcomes: PrepareChildOutcome[] = [];
		// When
		const decision = await prepareRuntimeSnapshot(fake.entryPath, fake.packageDir, fake.agentDir, async (entry) => {
			outcomes.push(await runPrepareChild(entry, [], { timeoutMs }));
		});
		// Then: the outcome settles only on the child's exit, so a killed child is gone too
		if (decision.kind !== "hand-off") throw new Error(`expected a hand-off, got ${decision.kind}`);
		expect(outcomes).toEqual([outcome]);
		expect(decision.entryUrl).toBe(pathToFileURL(join(decision.snapshotDir, "dist/bundle/cli.js")).href);
		expect(readdirSync(join(decision.snapshotDir, "claims"))).toContain(String(process.pid));
	});

	it.skipIf(!bunAvailable || process.platform !== "linux")(
		"under real Bun, keeps cold flushStartupCompileCache() RSS growth within the +56 MiB ceiling (#9215)",
		() => {
			const distMain = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
			if (!existsSync(distMain)) return;
			const dir = mkdtempSync(join(tmpdir(), "senpi-bun-rss-ceiling-9215-"));
			tempDirs.push(dir);
			const cacheDir = join(dir, "ncc");
			const probe = join(dir, "probe-rss.mjs");
			const compileCacheModule = fileURLToPath(new URL("../../src/compile-cache.ts", import.meta.url));
			writeFileSync(
				probe,
				`import { enableStartupCompileCache, flushStartupCompileCache } from ${JSON.stringify(pathToFileURL(compileCacheModule).href)};
await enableStartupCompileCache();
await import(${JSON.stringify(pathToFileURL(distMain).href)});
const rssBefore = process.memoryUsage.rss();
flushStartupCompileCache();
const rssAfter = process.memoryUsage.rss();
console.log(JSON.stringify({ deltaMiB: (rssAfter - rssBefore) / (1024 * 1024) }));
`,
			);
			const result = spawnSync("bun", [probe, "-p", "hi"], {
				encoding: "utf8",
				env: {
					...process.env,
					NODE_DISABLE_COMPILE_CACHE: undefined,
					NODE_COMPILE_CACHE: cacheDir,
				},
			});
			expect(result.status, result.stderr).toBe(0);
			const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as { deltaMiB: number };
			expect(report.deltaMiB).toBeLessThanOrEqual(56);
		},
	);

	const runtimes = [
		{ name: "node", command: process.execPath },
		...(bunAvailable ? [{ name: "bun", command: "bun" }] : []),
	];
	describe.skipIf(!posix).each(runtimes)("under $name", ({ command }) => {
		it.each(["SIGTERM", "SIGINT"] as const)(
			"%s kills the prepare child and ends the waiting launch of that signal, as without a child",
			async (signal) => {
				// Given: a launch waiting for a prepare child that never ends by itself
				const dir = mkdtempSync(join(tmpdir(), "senpi-prepare-child-signal-"));
				tempDirs.push(dir);
				const probePath = join(dir, "probe.js");
				const launchPath = join(dir, "launch.mjs");
				writeFileSync(probePath, PROBE_SOURCE);
				writeFileSync(
					launchPath,
					`import { runPrepareChild } from ${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)};
const outcome = await runPrepareChild(process.argv[2], []);
process.stdout.write(outcome);
process.exit(7);
`,
				);
				vi.stubEnv("PROBE_MODE", "hang");
				const probe = acceptProbe();
				const launch = spawn(command, [launchPath, probePath], { stdio: ["ignore", "pipe", "inherit"] });
				const exited = once(launch, "exit");
				const { ended } = await probe;
				// When
				launch.kill(signal);
				// Then
				const [code, endedBy] = await exited;
				expect({ code, endedBy }).toEqual({ code: null, endedBy: signal });
				await Promise.race([ended, rejectAfter(10_000, "the prepare child outlived the launch")]);
			},
		);
	});
});
