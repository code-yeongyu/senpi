import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitOutcome, RunGit, ScheduleTimeout } from "../src/written-files/scan-boundaries.ts";
import {
	cellFixture,
	cleanupFixtures,
	initRepo,
	put,
	reportedPaths,
	tempRoot,
} from "./written-files-index-fixtures.ts";

afterEach(() => {
	cleanupFixtures();
});

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function createVirtualClock(initialMs = 1_000) {
	let currentMs = initialMs;
	let nextId = 1;
	const timers = new Map<number, { readonly atMs: number; readonly fire: () => void }>();
	let notify: (() => void) | undefined;
	const scheduleTimeout: ScheduleTimeout = (ms, onTimeout) => {
		const id = nextId++;
		timers.set(id, { atMs: currentMs + Math.max(0, ms), fire: onTimeout });
		const waiter = notify;
		notify = undefined;
		waiter?.();
		return () => {
			timers.delete(id);
		};
	};
	return {
		now: () => currentMs,
		scheduleTimeout,
		nextTimer: () =>
			new Promise<void>((resolve) => {
				notify = resolve;
			}),
		advance(deltaMs: number): void {
			currentMs += deltaMs;
			for (const [id, entry] of [...timers]) {
				if (entry.atMs <= currentMs) {
					timers.delete(id);
					entry.fire();
				}
			}
		},
	};
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function blockingGit(binDir: string, pidFile: string): void {
	mkdirSync(binDir, { recursive: true });
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const script = [
		"#!/bin/sh",
		'if [ -n "$GIT_INDEX_FILE" ]; then',
		`  printf '%s\\n' "$$" > ${shellQuote(pidFile)}`,
		"  trap 'exit 0' TERM INT",
		"  while :; do sleep 1; done",
		"fi",
		`exec ${shellQuote(realGit)} "$@"`,
		"",
	].join("\n");
	const wrapper = join(binDir, "git");
	writeFileSync(wrapper, script);
	chmodSync(wrapper, 0o755);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean }> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve({ code: null, timedOut: true });
		}, timeoutMs);
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve({ code, timedOut: false });
		});
	});
}

// senpi#9700: the first refresh has its own generous limit and is shared; it is not a scan strike.
describe("written-files index refresh lifecycle", () => {
	it("waits for a long refresh without a strike or a saved over_budget verdict", async () => {
		const root = tempRoot();
		const cwd = join(root, "repo");
		mkdirSync(join(cwd, ".git"), { recursive: true });
		const indexPath = join(cwd, ".git", "index");
		writeFileSync(indexPath, "index bytes");
		const artifactsDir = join(root, "artifacts");
		const cachePath = join(root, "cwd-verdicts.json");
		const clock = createVirtualClock(10_000);
		const refresh = Promise.withResolvers<GitOutcome>();
		let refreshCalls = 0;
		let changed = false;
		const fakeGit: RunGit = async (args, options) => {
			if (args[0] === "rev-parse") return { kind: "ok", stdout: `${cwd}\n\n${indexPath}\n` };
			if (!args.includes("status")) return { kind: "exit", code: 1 };
			if (options.discardOutput === true) {
				refreshCalls += 1;
				return await refresh.promise;
			}
			return { kind: "ok", stdout: changed ? "# branch.oid 1111\0? src/new.ts\0" : "# branch.oid 1111\0" };
		};
		const fixture = cellFixture(cwd, artifactsDir, {
			git: fakeGit,
			now: clock.now,
			scheduleTimeout: clock.scheduleTimeout,
			timeoutMs: 500,
			cwdCachePath: cachePath,
		});
		const signal = new AbortController().signal;

		for (let attempt = 0; attempt < 3; attempt++) {
			const scheduled = clock.nextTimer();
			const cell = fixture.writtenFiles.open(fixture.ctx);
			await scheduled;
			clock.advance(500);
			await cell.ready;
			const outcome = await cell.settle(signal);
			cell.close();
			expect(outcome).toEqual({ kind: "unchecked", reason: "over_budget", disabled: false });
		}
		expect(refreshCalls).toBe(1);
		const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { entries?: Record<string, { kind?: string }> };
		expect(Object.values(cache.entries ?? {}).map((entry) => entry.kind)).not.toContain("over_budget");

		refresh.resolve({ kind: "ok", stdout: "" });
		const cell = fixture.writtenFiles.open(fixture.ctx);
		await cell.ready;
		changed = true;
		put(cwd, "src/new.ts", "export const created = 1;\n");
		const outcome = await cell.settle(signal);
		cell.close();

		expect(outcome?.kind).toBe("written");
		if (outcome?.kind === "written") expect(outcome.report.files).toEqual(["src/new.ts"]);
		expect(reportedPaths(fixture)).toEqual([join(cwd, "src", "new.ts")]);
		expect(refreshCalls).toBe(1);
	});

	it("ends the refresh process when the session closes", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "a.ts": "export const a = 1;\n" });
		const pidFile = join(root, "refresh.pid");
		const binDir = join(root, "bin");
		blockingGit(binDir, pidFile);
		const clock = createVirtualClock(10_000);
		const fixture = cellFixture(repo, join(root, "artifacts"), {
			now: clock.now,
			scheduleTimeout: clock.scheduleTimeout,
			timeoutMs: 500,
			env: () => ({ ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` }),
		});
		const cell = fixture.writtenFiles.open(fixture.ctx);
		await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
		const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
		clock.advance(500);
		await cell.ready;
		expect(isAlive(pid)).toBe(true);

		fixture.writtenFiles.close();

		await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000 });
		cell.close();
	});

	it("does not keep the process alive once its scan's budget ends", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "a.ts": "export const a = 1;\n" });
		const pidFile = join(repo, ".git", "refresh.pid");
		const binDir = join(root, "bin");
		blockingGit(binDir, pidFile);
		const script = join(root, "scan.mts");
		const importUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
		writeFileSync(
			script,
			[
				'import { watch } from "node:fs";',
				'import { join } from "node:path";',
				`import { createGitRunner, createNodeFsAccess } from ${importUrl("../src/written-files/scan-boundaries.ts")};`,
				`import { WorkspaceScanner } from ${importUrl("../src/written-files/workspace-scan.ts")};`,
				`import { workspaceFs } from ${importUrl("../src/written-files/workspace-fs.ts")};`,
				"const [cwd, artifactsDir, pidName] = process.argv.slice(2);",
				'const watcher = watch(join(cwd, ".git"), (_event, name) => { if (name === pidName) watcher.close(); });',
				"const fs = workspaceFs({ cwd, artifactsDir }, createNodeFsAccess());",
				"const scanner = new WorkspaceScanner({ cwd, artifactsDir, git: createGitRunner(() => process.env), fs, timeoutMs: 500 });",
				"scanner.scan();",
				"",
			].join("\n"),
		);
		const artifactsDir = join(root, "artifacts");
		const child = spawn(process.execPath, [script, repo, artifactsDir, "refresh.pid"], {
			env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
			stdio: "ignore",
		});
		const exited = await waitForExit(child, 4_000);

		expect(exited).toEqual({ code: 0, timedOut: false });
		const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
		await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000 });
	});
});
