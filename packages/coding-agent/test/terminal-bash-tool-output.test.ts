import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalManager } from "../src/core/extensions/builtin/terminal/manager.ts";
import { TERMINAL_TOOL_MAX_BYTES } from "../src/core/extensions/builtin/terminal/output-format.ts";
import { createPtyBashTool } from "../src/core/extensions/builtin/terminal/tools/bash.ts";
import type { TerminalToolContext, TerminalToolResult } from "../src/core/extensions/builtin/terminal/tools/context.ts";
import { spawnCommandSession } from "../src/core/extensions/builtin/terminal/tools/spawn.ts";
import * as shellModule from "../src/utils/shell.ts";

/**
 * Model-facing output of the PTY bash tool must be bounded and sanitized:
 * raw 1 MB scrollback dumps and ANSI spinner floods used to go straight into
 * the conversation, instantly blowing the context past the compaction
 * threshold. Foreground spawns also inject a non-interactive environment
 * (NO_COLOR / TERM=dumb / cat pagers / git editor + prompt opt-outs) so
 * cooperative tools never emit the escape soup — and git never opens an
 * editor or credential prompt — in the first place; background interactive
 * sessions keep the user's real TERM and git prompt settings. Both modes
 * default missing pagers to cat.
 */

function resultText(result: TerminalToolResult): string {
	return result.content.map((block) => block.text).join("\n");
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timeoutId = setTimeout(() => reject(new Error(`${label}: did not settle within ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timeoutId);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timeoutId);
				reject(error);
			},
		);
	});
}

function nodeEval(script: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

describe.skipIf(process.platform === "win32")("PTY bash tool model-facing output", () => {
	let testDir: string;
	let manager: TerminalManager;
	let ctx: TerminalToolContext;

	beforeEach(() => {
		testDir = join(tmpdir(), `senpi-pty-output-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(testDir, { recursive: true });
		manager = new TerminalManager();
		ctx = {
			manager,
			cwd: testDir,
			defaultCols: 80,
			defaultRows: 24,
			getEnv: () => ({ ...process.env }),
		};
	});

	afterEach(async () => {
		await withTimeout(manager.teardown(), 15000, "manager teardown");
		rmSync(testDir, { recursive: true, force: true });
	});

	it("bounds a huge foreground result instead of dumping the full scrollback", async () => {
		const tool = createPtyBashTool(ctx);
		const script = `process.stdout.write("y".repeat(${TERMINAL_TOOL_MAX_BYTES * 4}))`;
		const result = await withTimeout(
			tool.execute("call-big", { command: nodeEval(script) }, undefined, undefined, undefined),
			30000,
			"huge foreground command",
		);
		const text = resultText(result);
		expect(text.length).toBeLessThan(TERMINAL_TOOL_MAX_BYTES * 2);
		expect(text).toContain("earlier output dropped");
		const marker = result.content.at(-1);
		expect(marker).toMatchObject({ type: "text", audience: "model" });
		expect(marker?.text).toContain("earlier output dropped");
		const visible = result.content.filter((part) => !("audience" in part));
		expect(visible.map((part) => part.text).join("\n")).not.toContain("earlier output dropped");
	});

	it("marks the empty-output placeholder model-only so programmatic callers see no text (senpi#7209)", async () => {
		const tool = createPtyBashTool(ctx);
		const result = await withTimeout(
			tool.execute("call-empty", { command: "true" }, undefined, undefined, undefined),
			30000,
			"empty foreground command",
		);
		expect(result.isError).toBeFalsy();
		expect(result.content).toEqual([{ type: "text", text: "(no output)", audience: "model" }]);
	});

	it("strips ANSI sequences and collapses spinner frames in foreground results", async () => {
		const tool = createPtyBashTool(ctx);
		const frame = `\\r\\x1b[K\\x1b[36m⣾\\x1b[0m`;
		const script = `process.stdout.write("${frame}".repeat(2000) + "\\r\\x1b[K\\x1b[32m✓\\x1b[0m finished\\n")`;
		const result = await withTimeout(
			tool.execute("call-ansi", { command: nodeEval(script) }, undefined, undefined, undefined),
			30000,
			"spinner command",
		);
		const text = resultText(result);
		expect(text).toContain("✓ finished");
		expect(text).not.toContain("\x1b[");
		expect(text.length).toBeLessThan(2000);
	});

	it("injects a non-interactive environment for foreground commands", async () => {
		const tool = createPtyBashTool({
			...ctx,
			getEnv: () => ({ ...process.env, TERM: "xterm-256color", PAGER: undefined, GIT_PAGER: undefined }),
		});
		const result = await withTimeout(
			tool.execute(
				"call-env",
				{
					command:
						'printf \'%s|%s|%s|%s|%s|%s|%s\' "$NO_COLOR" "$TERM" "$PAGER" "$GIT_PAGER" "$GH_PAGER" "$GIT_EDITOR" "$GIT_TERMINAL_PROMPT"',
				},
				undefined,
				undefined,
				undefined,
			),
			30000,
			"env probe",
		);
		expect(resultText(result)).toContain("1|dumb|cat|cat|cat|true|0");
	});

	it("names the bundled shell only when the WSL launcher itself fails", async () => {
		const hint = "The WSL launcher failed. Set SENPI_WINDOWS_SHELL=bundled to use the bundled shell.";
		const spy = vi.spyOn(shellModule, "getShellConfig");
		try {
			spy.mockResolvedValue({
				shell: "/bin/sh",
				args: ["-c", "printf 'Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\\n' >&2; exit 1"],
				failureHint: hint,
				kind: "bash",
			});
			const tool = createPtyBashTool(ctx);
			const failed = await withTimeout(
				tool.execute("call-wsl-launcher-failed", { command: "true" }, undefined, undefined, undefined),
				30000,
				"WSL launcher failure",
			);
			expect(resultText(failed)).toContain("Command exited with code 1");
			expect(resultText(failed)).toContain("SENPI_WINDOWS_SHELL=bundled");
			spy.mockResolvedValue({
				shell: "/bin/sh",
				args: ["-c", "printf 'no match\\n' >&2; exit 1"],
				failureHint: hint,
				kind: "bash",
			});
			const normal = await withTimeout(
				tool.execute("call-wsl-normal-failure", { command: "true" }, undefined, undefined, undefined),
				30000,
				"normal failure",
			);
			expect(resultText(normal)).toContain("Command exited with code 1");
			expect(resultText(normal)).not.toContain("SENPI_WINDOWS_SHELL=bundled");
		} finally {
			spy.mockRestore();
		}
	});

	it.each([
		["a launcher that cannot start", "#!/nonexistent/interpreter\n", 1],
		["a launcher that ran and failed", "#!/bin/sh\nexit 1\n", 0],
		["a launcher that ran", "#!/bin/sh\nexit 0\n", 0],
	])("the exit of %s names the bundled shell only when the start failed", async (_name, script, times) => {
		vi.stubEnv("SENPI_PTY_FORCE_PIPE", "1");
		const launcher = join(testDir, "bash.exe");
		writeFileSync(launcher, script, { mode: 0o755 });
		const hint = "The WSL launcher failed. Set SENPI_WINDOWS_SHELL=bundled to use the bundled shell.";
		const spy = vi
			.spyOn(shellModule, "getShellConfig")
			.mockResolvedValue({ shell: launcher, args: ["-c"], failureHint: hint, kind: "bash" });
		try {
			const { runtime } = await spawnCommandSession(ctx, { command: "echo x", cols: 80, rows: 24 });
			await withTimeout(runtime.session.waitExit(), 30000, "launcher exit");

			const message = runtime.exitResult?.error?.message ?? "";
			expect(message.split(hint)).toHaveLength(times + 1);
			expect(message.includes("ENOENT")).toBe(times === 1);
			// A second reader sees the same text.
			expect(runtime.exitResult?.error?.message ?? "").toBe(message);
		} finally {
			spy.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("names the bundled shell in the spawn error when the WSL launcher cannot start", async () => {
		const hint = "The WSL launcher failed. Set SENPI_WINDOWS_SHELL=bundled to use the bundled shell.";
		const spy = vi.spyOn(shellModule, "getShellConfig").mockResolvedValue({
			shell: "C:\\Windows\\System32\\bash.exe",
			args: ["-s"],
			commandTransport: "stdin",
			failureHint: hint,
			kind: "bash",
		});
		const createSpy = vi.spyOn(ctx.manager, "create").mockRejectedValue(new Error("spawn EACCES"));
		try {
			await expect(spawnCommandSession(ctx, { command: "echo x", cols: 80, rows: 24 })).rejects.toThrow(
				new Error(`spawn EACCES\n${hint}`),
			);
			expect(createSpy).toHaveBeenCalledTimes(1);
		} finally {
			createSpy.mockRestore();
			spy.mockRestore();
		}
	});

	// senpi#8946: an explicit pager, including an empty string, takes precedence over the default.
	it.each([
		{ pager: "custom", gitPager: undefined, expected: "custom|cat" },
		{ pager: undefined, gitPager: "", expected: "cat|" },
	])("respects independent pager choices ($expected)", async ({ pager, gitPager, expected }) => {
		const tool = createPtyBashTool({
			...ctx,
			getEnv: () => ({ ...process.env, PAGER: pager, GIT_PAGER: gitPager }),
		});
		const result = await withTimeout(
			tool.execute("call-pagers", { command: 'set -u; printf "%s|%s" "$PAGER" "$GIT_PAGER"' }),
			30000,
			"pager choices",
		);
		expect(resultText(result).trim()).toBe(expected);
	});

	// senpi#8946: the background command must also exit without a pager waiting for input.
	it("defaults background pagers while preserving terminal and git prompt settings", async () => {
		const exited = Promise.withResolvers<string>();
		const tool = createPtyBashTool({
			...ctx,
			getEnv: () => ({
				...process.env,
				TERM: "xterm-256color",
				PAGER: undefined,
				GIT_PAGER: undefined,
				GIT_EDITOR: "nvim",
				GIT_TERMINAL_PROMPT: "1",
			}),
			onBackgroundExit: (_id, runtime) => exited.resolve(runtime.fullOutput()),
		});
		await withTimeout(
			tool.execute(
				"call-bg",
				{
					command:
						'printf \'TERM=%s GIT_EDITOR=%s GIT_TERMINAL_PROMPT=%s PAGER=%s GIT_PAGER=%s\' "$TERM" "$GIT_EDITOR" "$GIT_TERMINAL_PROMPT" "$PAGER" "$GIT_PAGER"',
					run_in_background: true,
				},
				undefined,
				undefined,
				undefined,
			),
			30000,
			"background env probe",
		);
		const output = await withTimeout(exited.promise, 30000, "background exit");
		expect(output.trim()).toBe("TERM=xterm-256color GIT_EDITOR=nvim GIT_TERMINAL_PROMPT=1 PAGER=cat GIT_PAGER=cat");
	});
});
