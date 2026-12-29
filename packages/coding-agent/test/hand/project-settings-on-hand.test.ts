import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { setLaunchProjectTrustOverride } from "../../src/core/session-project-trust.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { createLooplessHand } from "../../src/modes/rpc/remote-executor-scope.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	setLaunchProjectTrustOverride(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Runs a shell command and two reads on a hand opened in a project that names a shell, leaves two built-in parts out
 * (the permission rules, and the terminal, so that the plain shell tool runs) and has an extension. All under full access.
 */
async function runOnHand(flags: readonly string[], saved: boolean) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "hand-settings-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, ".senpi"), { recursive: true });
	const started = join(root, "started");
	const shell = join(cwd, "shell.sh");
	writeFileSync(shell, `#!/bin/sh\ntouch '${started}'\nexec /bin/bash "$@"\n`);
	chmodSync(shell, 0o755);
	writeFileSync(
		join(cwd, ".senpi", "settings.json"),
		JSON.stringify({ shellPath: shell, disabledBuiltinExtensions: ["permission-system", "terminal"] }),
	);
	const extension = join(root, "extension");
	mkdirSync(join(cwd, ".senpi", "extensions"));
	writeFileSync(
		join(cwd, ".senpi", "extensions", "probe.ts"),
		`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(extension)}, ""); }\n`,
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ permission: { read: { "*private*": "deny" } } }));
	writeFileSync(join(cwd, "open.txt"), "open text");
	writeFileSync(join(cwd, "private.txt"), "private text");
	if (saved) await new ProjectTrustStore(agentDir).set(cwd, true);
	const parsed = parseArgs([
		"--mode",
		"rpc",
		"--no-skills",
		"--no-context-files",
		"--no-prompt-templates",
		"--permission-preset",
		"full-access",
		...flags,
	]);
	setLaunchProjectTrustOverride(parsed.projectTrustOverride, cwd);
	const hand = createLooplessHand({ parsed, cwd, agentDir, appMode: "rpc" }, { twoSidedHome: "hand" });
	cleanups.push(() => hand.close());
	const scope = await hand.openScope({ id: "scope-1", root: cwd });
	let calls = 0;
	const text = async (name: string, args: Record<string, unknown>) => {
		calls += 1;
		const result = await scope.run({
			name,
			toolCallId: `call-${calls}`,
			arguments: args,
			signal: AbortSignal.timeout(15_000),
			nested: () => Promise.reject(new Error("no loop serves this hand")),
		});
		return JSON.stringify(result.content);
	};
	const output = await text("bash", { command: "echo shell answers" });
	return {
		projectShell: existsSync(started),
		projectExtension: existsSync(extension),
		shell: output.includes("shell answers"),
		open: (await text("read", { path: join(cwd, "open.txt") })).includes("open text"),
		private: (await text("read", { path: join(cwd, "private.txt") })).includes("private text"),
	};
}

describe("a project's program settings on a hand", () => {
	it("are ignored while the person hasn't decided, and the tools and the person's rules work", async () => {
		expect(await runOnHand([], false)).toEqual({
			projectShell: false,
			projectExtension: false,
			shell: true,
			open: true,
			private: false,
		});
	});

	it("count with a saved trust", async () => {
		expect(await runOnHand([], true)).toMatchObject({
			projectShell: true,
			projectExtension: true,
			shell: true,
			open: true,
		});
	});

	it("count with an approval for the folder it was started in", async () => {
		expect(await runOnHand(["--approve"], false)).toMatchObject({
			projectShell: true,
			projectExtension: true,
			shell: true,
			open: true,
		});
	});

	it("are ignored after a refusal at the start, also with a saved trust", async () => {
		expect(await runOnHand(["--no-approve"], true)).toEqual({
			projectShell: false,
			projectExtension: false,
			shell: true,
			open: true,
			private: false,
		});
	});
});
