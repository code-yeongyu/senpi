import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSettingsPath, SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { getShellConfig } from "../../../src/utils/shell.ts";

// senpi#10225: a non-string `shellPath` reached `normalizePath()` and crashed startup with
// `TypeError: startsWith is not a function`. Invalid values are ignored with a notice; startup continues.
const INVALID_SHELL_PATHS: ReadonlyArray<{ value: unknown; typeLabel: string }> = [
	{ value: 5, typeLabel: "number" },
	{ value: 0, typeLabel: "number" },
	{ value: true, typeLabel: "boolean" },
	{ value: false, typeLabel: "boolean" },
	{ value: null, typeLabel: "null" },
	{ value: [], typeLabel: "array" },
	{ value: ["/bin/bash"], typeLabel: "array" },
	{ value: {}, typeLabel: "object" },
	{ value: "   ", typeLabel: "blank string" },
];

const CLI = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));

describe("issue #10225 non-string shellPath", () => {
	let root = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-10225-"));
		agentDir = join(root, "agent");
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function writeSettings(scope: "global" | "project", settings: unknown): string {
		const path = getSettingsPath(projectDir, agentDir, scope);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(settings));
		return path;
	}

	async function start(projectTrusted: boolean) {
		if (projectTrusted) await new ProjectTrustStore(agentDir).set(projectDir, true);
		return SettingsManager.create(projectDir, agentDir, { projectTrusted });
	}

	function noticeFor(file: string, typeLabel: string): string {
		return `"shellPath" in ${file} must be a non-blank string, got ${typeLabel}; the setting is ignored.`;
	}

	describe("1. invalid shellPath values are ignored without rewriting the file", () => {
		for (const scope of ["global", "project"] as const) {
			for (const { value, typeLabel } of INVALID_SHELL_PATHS) {
				it(`ignores ${JSON.stringify(value)} in ${scope} settings`, async () => {
					const path = writeSettings(scope, { shellPath: value, defaultThinkingLevel: "high" });
					const before = readFileSync(path, "utf8");
					const manager = await start(true);

					expect(() => manager.getShellPath()).not.toThrow();
					expect(manager.getShellPath()).toBeUndefined();

					const errors = manager.drainErrors();
					expect(errors).toHaveLength(1);
					expect(errors[0]?.error.message).toBe(noticeFor(path, typeLabel));
					expect(errors[0]?.error.message).toContain("shellPath");
					expect(errors[0]?.error.message).toContain(path);
					expect(errors[0]?.kind).toBe("notice");
					expect(manager.getLoadFailures()).toEqual([]);

					const scoped = scope === "global" ? manager.getGlobalSettings() : manager.getProjectSettings();
					expect(scoped.shellPath).toBeUndefined();
					expect(scoped.defaultThinkingLevel).toBe("high");
					expect(readFileSync(path, "utf8")).toBe(before);
				});
			}
		}
	});

	describe("2. omitted and valid shellPath values keep working", () => {
		it("returns undefined when shellPath is omitted", async () => {
			writeSettings("global", { theme: "dark" });
			const manager = await start(true);
			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors()).toEqual([]);
		});

		it.each([
			["/bin/bash", "/bin/bash"],
			["~/bin/bash", join(homedir(), "bin/bash")],
			["", ""],
			["C:\\Windows\\System32\\bash.exe", "C:\\Windows\\System32\\bash.exe"],
			["/opt/my shell/bash", "/opt/my shell/bash"],
		] as const)("keeps valid shellPath %j", async (given, expected) => {
			writeSettings("global", { shellPath: given });
			const manager = await start(true);
			expect(manager.getShellPath()).toBe(expected);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("3. precedence and project trust", () => {
		it("keeps a valid global shellPath when the trusted project value is invalid", async () => {
			writeSettings("global", { shellPath: "/bin/bash" });
			const projectPath = writeSettings("project", { shellPath: 5 });
			const manager = await start(true);

			expect(manager.getShellPath()).toBe("/bin/bash");
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([noticeFor(projectPath, "number")]);
		});

		it("uses a valid trusted project shellPath when the global value is invalid", async () => {
			const globalPath = writeSettings("global", { shellPath: true });
			writeSettings("project", { shellPath: "/bin/zsh" });
			const manager = await start(true);

			expect(manager.getShellPath()).toBe("/bin/zsh");
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([noticeFor(globalPath, "boolean")]);
		});

		it("returns undefined and emits two diagnostics when both scopes are invalid", async () => {
			const globalPath = writeSettings("global", { shellPath: [] });
			const projectPath = writeSettings("project", { shellPath: {} });
			const manager = await start(true);

			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([
				noticeFor(globalPath, "array"),
				noticeFor(projectPath, "object"),
			]);
		});

		it("does not load or diagnose an untrusted project file, then diagnoses it once trusted", async () => {
			const projectPath = writeSettings("project", { shellPath: 5 });
			const manager = await start(false);

			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors()).toEqual([]);

			await new ProjectTrustStore(agentDir).set(projectDir, true);
			manager.setProjectTrusted(true);

			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors().map((entry) => entry.error.message)).toEqual([noticeFor(projectPath, "number")]);
		});

		it("classifies an undecided project's invalid shellPath as untrusted and withholds the type notice until trusted", async () => {
			writeSettings("project", { shellPath: 5, defaultThinkingLevel: "high" });
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellPath()).toBeUndefined();
			const undecided = manager.drainErrors();
			expect(undecided.some((entry) => entry.error.message.includes("must be a non-blank string"))).toBe(false);
			expect(
				undecided.some(
					(entry) =>
						entry.error.message.includes("shellPath") &&
						entry.error.message.includes("haven't trusted this project"),
				),
			).toBe(true);
			expect(manager.getProjectSettings().shellPath).toBeUndefined();
			expect(manager.getProjectSettings().defaultThinkingLevel).toBe("high");

			await new ProjectTrustStore(agentDir).set(projectDir, true);
			const trusted = SettingsManager.create(projectDir, agentDir);
			expect(trusted.getShellPath()).toBeUndefined();
			expect(trusted.drainErrors().map((entry) => entry.error.message)).toEqual([
				noticeFor(getSettingsPath(projectDir, agentDir, "project"), "number"),
			]);
		});
	});

	describe("4. reload, repeated reads, runtime overrides, and broken files", () => {
		it("records the reselected project settings path on a shellPath notice after reload", async () => {
			const jsonPath = writeSettings("project", { shellPath: "/bin/bash" });
			const manager = await start(true);
			expect(manager.getShellPath()).toBe("/bin/bash");
			expect(manager.drainErrors()).toEqual([]);

			const jsoncPath = join(dirname(jsonPath), "settings.jsonc");
			writeFileSync(jsoncPath, JSON.stringify({ shellPath: 5 }));
			await manager.reload();

			const notices = manager
				.drainErrors()
				.filter((entry) => entry.error.message.includes("must be a non-blank string"));
			expect(notices).toHaveLength(1);
			expect(notices[0]?.path).toBe(jsoncPath);
			expect(notices[0]?.error.message).toBe(noticeFor(jsoncPath, "number"));
			expect(notices[0]?.error.message).toContain(jsoncPath);
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("recovers after reload once the file is fixed", async () => {
			const path = writeSettings("global", { shellPath: 5 });
			const manager = await start(true);
			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors()).toHaveLength(1);

			writeFileSync(path, JSON.stringify({ shellPath: "/bin/bash" }));
			await manager.reload();

			expect(manager.getShellPath()).toBe("/bin/bash");
			expect(manager.drainErrors()).toEqual([]);
		});

		it("does not add duplicate diagnostics on repeated getShellPath calls", async () => {
			writeSettings("global", { shellPath: 5 });
			const manager = await start(true);
			expect(manager.drainErrors()).toHaveLength(1);

			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.getShellPath()).toBeUndefined();
			expect(manager.drainErrors()).toEqual([]);
		});

		it("does not throw when a runtime override supplies a non-string shellPath", async () => {
			writeSettings("global", { shellPath: "/bin/bash" });
			const manager = await start(true);
			manager.applyOverrides({ shellPath: 5 as unknown as string });

			expect(() => manager.getShellPath()).not.toThrow();
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("does not return a whitespace-only runtime shellPath override", async () => {
			writeSettings("global", { shellPath: "/bin/bash" });
			const manager = await start(true);
			manager.applyOverrides({ shellPath: "   " });

			expect(() => manager.getShellPath()).not.toThrow();
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("keeps existing behavior for empty and truncated settings files", async () => {
			const path = getSettingsPath(projectDir, agentDir, "global");
			mkdirSync(dirname(path), { recursive: true });

			writeFileSync(path, "");
			const empty = await start(true);
			expect(empty.getShellPath()).toBeUndefined();
			expect(empty.drainErrors()).toEqual([]);

			writeFileSync(path, '{"theme":');
			const truncated = await start(true);
			expect(truncated.getShellPath()).toBeUndefined();
			expect(truncated.drainErrors()).toMatchObject([{ scope: "global", path, kind: "load" }]);
		});

		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"keeps existing behavior for an unreadable settings file",
			async () => {
				const path = getSettingsPath(projectDir, agentDir, "global");
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, JSON.stringify({ shellPath: "/bin/bash" }));
				chmodSync(path, 0o000);
				try {
					const unreadable = await start(true);
					expect(unreadable.getShellPath()).toBeUndefined();
					const errors = unreadable.drainErrors();
					expect(errors).toHaveLength(1);
					expect(errors[0]?.kind).toBe("load");
					expect(errors[0]?.error.message).toMatch(/EACCES|permission denied/i);
				} finally {
					chmodSync(path, 0o644);
				}
			},
		);
	});

	describe("5. CLI print mode", () => {
		it("prints the notice once and continues with the default shell", async () => {
			const path = writeSettings("global", { shellPath: 5 });
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 20_000);
			const child = spawn("bun", [CLI, "--print-prompt-sizes", "--offline", "--approve"], {
				cwd: projectDir,
				env: {
					...process.env,
					SENPI_CODING_AGENT_DIR: agentDir,
					SENPI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
					PI_OFFLINE: "1",
					PI_SKIP_VERSION_CHECK: "1",
					PI_SKIP_RUNTIME_NOTICE: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
				signal: controller.signal,
			});
			try {
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (text: string) => {
					stdout += text;
				});
				child.stderr.setEncoding("utf8").on("data", (text: string) => {
					stderr += text;
				});
				const code = await new Promise<number | null>((resolve, reject) => {
					child.once("error", reject);
					child.once("close", resolve);
				});

				const notice = noticeFor(path, "number");
				expect(stderr).not.toContain("startsWith is not a function");
				expect(stdout).not.toContain("startsWith is not a function");
				expect(stderr.split(notice).length - 1).toBe(1);
				expect(code).toBe(0);
				expect(JSON.parse(stdout)).toMatchObject({ total: expect.any(Object) });
				expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ shellPath: 5 }));

				const defaultShell = await getShellConfig(undefined);
				expect(defaultShell.shell.length).toBeGreaterThan(0);
			} finally {
				clearTimeout(timeout);
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}
		});
	});
});
