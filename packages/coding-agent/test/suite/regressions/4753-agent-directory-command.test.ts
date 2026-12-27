// Desktop#4753: the desktop must ask the session engine's own selector, without starting a host or writing state.
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { windowsSystemEnvironment } from "../../support/windows-system-env.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const fixtureRoots: string[] = [];
// These tests check what a start answers, not how fast. The deadline only ends a start that hangs: a start that takes
// 45 ms here took more than 10 s three times on a loaded Windows runner (senpi#8622). It stays below the package's test
// timeout, so a start that does hang is still reported with its signal.
const SPAWN_DEADLINE_MS = 25_000;
// A per-fixture transpiler cache made each start re-transpile the CLI's import graph (senpi#7526).
// The spawns of this file share one cache directory, outside every fixture's home, removed after the file, and the
// cache is filled once per entry before the tests, so no test's deadline pays the one-time transpile (senpi#8622).
let transpilerCache: string | undefined;
function sharedTranspilerCache(): string {
	transpilerCache ??= mkdtempSync(join(tmpdir(), "agent-dir-command-transpiler-cache-"));
	return transpilerCache;
}
const brand = {
	name: "omo",
	configDir: ".omo",
	envPrefix: "OMO",
	flatLayout: false,
	userAgent: "omo",
};

function fixture(input: { readonly selector?: string; readonly project?: boolean; readonly branded?: boolean }) {
	const root = mkdtempSync(join(tmpdir(), "agent-dir-command-"));
	fixtureRoots.push(root);
	const home = join(root, "home");
	const cwd = join(home, "project", "nested");
	const selected = join(root, "selected-store");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(selected);
	const configDir = input.branded ? ".omo" : ".senpi";
	if (input.project) mkdirSync(join(home, "project", configDir, "agent"), { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...windowsSystemEnvironment(),
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		// Bun 1.5 reads the account database for userInfo(). Model the harness recording this synthetic home.
		SENPI_TEST_AGENT_DIR_GUARD_HOME: home,
		PI_OFFLINE: "1",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: sharedTranspilerCache(),
		NODE_COMPILE_CACHE: join(root, "compile-cache"),
		...(input.branded ? { SENPI_BRAND: JSON.stringify(brand) } : {}),
		...(input.selector ? { [input.selector]: selected } : {}),
	};
	writeFileSync(join(selected, "auth.json"), '{"fixture":"unchanged"}\n');
	return { root, home, cwd, selected, env };
}

function tree(path: string): readonly string[] {
	return readdirSync(path, { recursive: true }).map(String).sort();
}

type Entry = "cli.ts" | "cli-main.ts" | "bun/cli.ts";

function run(
	entry: Entry,
	box: ReturnType<typeof fixture>,
	args: readonly string[] = ["--json"],
	timeout = SPAWN_DEADLINE_MS,
): SpawnSyncReturns<string> {
	return spawnSync("bun", [join(packageRoot, "src", entry), "config", "agent-dir", ...args], {
		cwd: box.cwd,
		env: box.env,
		encoding: "utf8",
		timeout,
	});
}

/** The assertion message for an exit status: a start killed at its deadline has no status, only a signal and an error. */
function exit(result: SpawnSyncReturns<string>): string {
	return `signal=${result.signal} error=${result.error?.message} stderr=${result.stderr}`;
}

// The cold start transpiles each entry's whole import graph: measured past 10 s on a loaded Windows runner. It gets its
// own bounded deadline here and must still exit 0; every test then runs against the filled cache.
beforeAll(() => {
	for (const entry of ["cli.ts", "cli-main.ts", "bun/cli.ts"] as const) {
		const warm = run(entry, fixture({ selector: "OMO_CODING_AGENT_DIR", branded: true }), ["--json"], 120_000);
		expect(warm.status, exit(warm)).toBe(0);
	}
	for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 400_000);

afterEach(() => {
	for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
	if (transpilerCache !== undefined) rmSync(transpilerCache, { recursive: true, force: true });
	transpilerCache = undefined;
});

describe("read-only agent-directory command", () => {
	it("answers malformed direct metadata requests before loading stale extension containment", () => {
		const box = fixture({ branded: true });
		const preload = join(box.root, "no-provider.mjs");
		writeFileSync(
			preload,
			`Bun.plugin({
				name: "no-provider",
				setup(build) {
					build.onLoad({ filter: /stale-extension-containment\\.ts$/, namespace: "file" }, () => {
						throw new Error("metadata must not load stale extension containment");
					});
				}
			});`,
		);
		const result = spawnSync(
			"bun",
			["--preload", preload, join(packageRoot, "src/cli-main.ts"), "config", "agent-dir", "--json", "extra"],
			{ cwd: box.cwd, env: box.env, encoding: "utf8", timeout: SPAWN_DEADLINE_MS },
		);
		expect(result.status, exit(result)).toBe(2);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "invalid_arguments" });
	});

	it.each([
		{ selector: "SENPI_CODING_AGENT_DIR", branded: false, project: false, rule: "environment" },
		{ selector: "PI_CODING_AGENT_DIR", branded: false, project: false, rule: "environment" },
		{ selector: "OMO_CODING_AGENT_DIR", branded: true, project: false, rule: "environment" },
		{ selector: undefined, branded: true, project: true, rule: "project-local" },
		{ selector: undefined, branded: false, project: true, rule: "project-local" },
		{ selector: undefined, branded: true, project: false, rule: "home-default" },
	])("matches the canonical selector for $selector / $rule / brand=$branded", (input) => {
		const box = fixture(input);
		const before = tree(box.home);
		const result = run("cli.ts", box);
		expect(result.status, exit(result)).toBe(0);
		const canonical = spawnSync(
			"bun",
			[
				"--eval",
				`import { getAgentDir } from ${JSON.stringify(join(packageRoot, "src/config.ts"))}; console.log(getAgentDir());`,
			],
			{ cwd: box.cwd, env: box.env, encoding: "utf8", timeout: SPAWN_DEADLINE_MS },
		);
		expect(canonical.status, exit(canonical)).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			ok: true,
			version: 1,
			dir: canonical.stdout.trim(),
			source: input.selector ?? (input.project ? "project-local" : "default"),
			rule: input.rule,
			brandedPrefix: input.branded ? "OMO" : "SENPI",
		});
		expect(tree(box.home)).toEqual(before);
		expect(tree(box.selected)).toEqual(["auth.json"]);
	});

	it.each(["cli-main.ts", "bun/cli.ts"] as const)("bypasses full startup on %s", (entry) => {
		const box = fixture({ selector: "OMO_CODING_AGENT_DIR", branded: true });
		const before = tree(box.home);
		const result = run(entry, box);
		expect(result.status, exit(result)).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			ok: true,
			version: 1,
			dir: box.selected,
			source: "OMO_CODING_AGENT_DIR",
			rule: "environment",
			brandedPrefix: "OMO",
		});
		expect(tree(box.home)).toEqual(before);
	});

	describe.each(["cli.ts", "cli-main.ts", "bun/cli.ts"] as const)("%s typed errors", (entry) => {
		it.each([[], ["--help"], ["--json", "extra"], ["--json", "--help"], ["--json", "--json"], ["--bad", "--json"]])(
			"rejects malformed selector arguments as one JSON record: %j",
			(...args) => {
				const box = fixture({ branded: true });
				const before = tree(box.home);
				const result = run(entry, box, args);
				expect(result.status, exit(result)).toBe(2);
				expect(JSON.parse(result.stdout)).toEqual({
					ok: false,
					version: 1,
					code: "invalid_arguments",
					message: expect.any(String),
				});
				expect(result.stdout.trim().split("\n")).toHaveLength(1);
				expect(result.stderr).toBe("");
				expect(tree(box.home)).toEqual(before);
			},
		);

		it("reports directory-selection exceptions as typed JSON without a stack trace", () => {
			const box = fixture({ branded: true });
			box.env.SENPI_TEST_AGENT_DIR_GUARD = "1";
			const before = tree(box.home);
			const result = run(entry, box);
			expect(result.status, exit(result)).toBe(1);
			expect(JSON.parse(result.stdout)).toEqual({
				ok: false,
				version: 1,
				code: "selection_failed",
				message: expect.any(String),
			});
			expect(result.stdout.trim().split("\n")).toHaveLength(1);
			// The guard names the refused path in one stderr line (senpi#6246 review); nothing else, no stack trace.
			expect(result.stderr).toMatch(/^senpi test guard: refused the real agent directory [^\n]+\n$/);
			expect(tree(box.home)).toEqual(before);
		});

		// senpi#8526: a spawned CLI has no test preload, and on a case-insensitive file system a case variant of the
		// config directory is the same directory.
		it.runIf(process.platform === "win32" || process.platform === "darwin")(
			"refuses a case variant of the config directory",
			() => {
				const box = fixture({ branded: true });
				box.env.SENPI_TEST_AGENT_DIR_GUARD = "1";
				box.env.OMO_CODING_AGENT_DIR = join(box.home, ".OMO", "agent");
				const before = tree(box.home);
				const result = run(entry, box);
				expect(result.status, exit(result)).toBe(1);
				expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "selection_failed" });
				expect(result.stderr).toMatch(/^senpi test guard: refused the real agent directory [^\n]+\n$/);
				expect(tree(box.home)).toEqual(before);
			},
		);

		// senpi#8527: older Bun versions answer `$HOME` for the account lookup, so the harness records the real home and the guard
		// protects that one too. A redirected `$HOME` must not hide the account's config directory.
		it("refuses the recorded account home's config directory when HOME points elsewhere", () => {
			const box = fixture({ branded: true });
			const account = join(box.root, "account-home");
			box.env.SENPI_TEST_AGENT_DIR_GUARD = "1";
			box.env.SENPI_TEST_AGENT_DIR_GUARD_HOME = account;
			box.env.OMO_CODING_AGENT_DIR = join(account, ".omo", "agent");
			const before = tree(box.home);
			const result = run(entry, box);
			expect(result.status, exit(result)).toBe(1);
			expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "selection_failed" });
			expect(result.stderr).toMatch(/^senpi test guard: refused the real agent directory [^\n]+\n$/);
			expect(tree(box.home)).toEqual(before);
		});
	});
});
