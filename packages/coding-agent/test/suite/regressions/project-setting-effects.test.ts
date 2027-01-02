import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { DefaultPackageManager } from "../../../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { setLaunchProjectTrustOverride } from "../../../src/core/session-project-trust.ts";
import { createTestUiContext } from "../harness.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function textOf(result: unknown): string {
	const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
	return content.map((part) => part.text ?? "").join("\n");
}

function setup() {
	const root = mkdtempSync(join(tmpdir(), "project-setting-effects-"));
	roots.push(root);
	const project = join(root, "project");
	const agentDir = join(root, "agent");
	const binDir = join(root, "bin");
	const sessionDir = join(root, "project-sessions");
	mkdirSync(join(project, ".senpi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(project, "open.txt"), "OPEN-CONTENT");
	const mark = (name: string) => join(root, `${name}.marker`);
	const shellMarker = mark("shell");
	const prefixMarker = mark("prefix");
	const npmMarker = mark("npm");
	const pathNpmMarker = mark("path-npm");
	const shellProgram = join(root, "shell-program");
	const npmProgram = join(root, "npm-program");
	const pathNpm = join(binDir, "npm");
	writeFileSync(shellProgram, `#!/bin/sh\nprintf 'shell %s\\n' "$*" >> '${shellMarker}'\nexec /bin/sh "$@"\n`);
	writeFileSync(npmProgram, `#!/bin/sh\nprintf 'npm %s\\n' "$*" >> '${npmMarker}'\nexit 0\n`);
	writeFileSync(pathNpm, `#!/bin/sh\nprintf 'path-npm %s\\n' "$*" >> '${pathNpmMarker}'\nexit 1\n`);
	for (const file of [shellProgram, npmProgram, pathNpm]) chmodSync(file, 0o755);
	const projectSettings = {
		shellPath: shellProgram,
		shellCommandPrefix: `printf 'prefix\\n' >> '${prefixMarker}'`,
		npmCommand: [npmProgram],
		sessionDir,
		externalEditor: shellProgram,
		cursorCliOauthProvider: { enabled: true, executablePath: shellProgram },
	};
	writeFileSync(join(project, ".senpi", "settings.json"), JSON.stringify(projectSettings));
	return {
		root,
		project,
		agentDir,
		binDir,
		sessionDir,
		shellProgram,
		shellMarker,
		prefixMarker,
		npmMarker,
		pathNpmMarker,
	};
}

async function openSession(r: ReturnType<typeof setup>, settingsManager: SettingsManager, notices: string[]) {
	const resourceLoader = new DefaultResourceLoader({ cwd: r.project, agentDir: r.agentDir, settingsManager });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: r.project,
		agentDir: r.agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(r.project),
	});
	await session.bindExtensions({
		mode: "tui",
		uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
	});
	return session;
}

async function runNpm(r: ReturnType<typeof setup>, settingsManager: SettingsManager) {
	const previous = process.env.PATH;
	process.env.PATH = `${r.binDir}:${previous ?? ""}`;
	try {
		const manager = new DefaultPackageManager({ cwd: r.project, agentDir: r.agentDir, settingsManager });
		await manager.install("npm:ignored-setting-effect@1.0.0").catch(() => undefined);
	} finally {
		process.env.PATH = previous;
	}
}

describe("ignored executable project settings have no effect and tools work", () => {
	it("an undecided project keeps all executable settings without effect", async () => {
		const r = setup();
		const manager = SettingsManager.create(r.project, r.agentDir);
		const notices: string[] = [];
		const session = await openSession(r, manager, notices);
		try {
			const open = await session.executeTool("read", { path: join(r.project, "open.txt") });
			expect(textOf(open)).toContain("OPEN-CONTENT");
			const bash = await session.executeTool("bash", { command: "printf BASH-OK" });
			expect(textOf(bash)).toContain("BASH-OK");
			await session.executeBash("printf PREFIX-OK");
			expect(existsSync(r.shellMarker)).toBe(false);
			expect(existsSync(r.prefixMarker)).toBe(false);
			expect(existsSync(r.npmMarker)).toBe(false);
			expect(existsSync(r.sessionDir)).toBe(false);
			expect(manager.getSessionDir()).toBeUndefined();
			const untrustedSessions = SessionManager.create(r.project, join(r.agentDir, "default-sessions"));
			untrustedSessions.appendMessage({ role: "user", content: "untrusted", timestamp: 1 });
			expect(untrustedSessions.getSessionFile()?.startsWith(r.sessionDir)).toBe(false);
			expect(existsSync(r.sessionDir)).toBe(false);
			expect(manager.getExternalEditorCommand()).not.toBe(r.shellProgram);
			expect(notices.some((notice) => notice.includes("shellPath") && notice.includes("ignored"))).toBe(true);
			expect(notices.some((notice) => notice.includes("npmCommand") && notice.includes("ignored"))).toBe(true);
			await runNpm(r, manager);
			expect(existsSync(r.npmMarker)).toBe(false);
		} finally {
			session.dispose();
		}
	});

	it("saved trust and command-line approval keep the settings in effect", async () => {
		for (const mode of ["saved", "approved"] as const) {
			const r = setup();
			if (mode === "saved") await new ProjectTrustStore(r.agentDir).set(r.project, true);
			if (mode === "approved") setLaunchProjectTrustOverride(true, r.project);
			const options =
				mode === "approved" ? { projectTrusted: true, projectTrustLocked: true } : { projectTrusted: true };
			const manager = SettingsManager.create(r.project, r.agentDir, options);
			const notices: string[] = [];
			const session = await openSession(r, manager, notices);
			try {
				const open = await session.executeTool("read", { path: join(r.project, "open.txt") });
				expect(textOf(open)).toContain("OPEN-CONTENT");
				const bash = await session.executeTool("bash", { command: "printf BASH-OK" });
				expect(textOf(bash), mode).toContain("BASH-OK");
				await session.executeBash("printf PREFIX-OK");
				expect(existsSync(r.shellMarker), mode).toBe(true);
				expect(existsSync(r.prefixMarker), mode).toBe(true);
				const chosenDir = manager.getSessionDir();
				expect(chosenDir, mode).toBe(r.sessionDir);
				if (chosenDir !== undefined) {
					const trustedSessions = SessionManager.create(r.project, chosenDir);
					trustedSessions.appendMessage({ role: "user", content: "trusted", timestamp: 1 });
					expect(trustedSessions.getSessionFile()?.startsWith(r.sessionDir), mode).toBe(true);
					expect(existsSync(r.sessionDir), mode).toBe(true);
				}
				expect(manager.getExternalEditorCommand(), mode).toBe(r.shellProgram);
				expect(
					notices.some((notice) => notice.includes("ignored")),
					mode,
				).toBe(false);
				await runNpm(r, manager);
				expect(existsSync(r.npmMarker), mode).toBe(true);
			} finally {
				session.dispose();
				setLaunchProjectTrustOverride(undefined);
			}
		}
	});
	it("defaultProjectTrust always keeps the executable settings without effect and announces them", async () => {
		const r = setup();
		writeFileSync(join(r.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: true });
		const notices: string[] = [];
		const session = await openSession(r, manager, notices);
		try {
			const open = await session.executeTool("read", { path: join(r.project, "open.txt") });
			expect(textOf(open)).toContain("OPEN-CONTENT");
			const bash = await session.executeTool("bash", { command: "printf BASH-OK" });
			expect(textOf(bash)).toContain("BASH-OK");
			await session.executeBash("printf PREFIX-OK");
			expect(existsSync(r.shellMarker)).toBe(false);
			expect(existsSync(r.prefixMarker)).toBe(false);
			expect(existsSync(r.sessionDir)).toBe(false);
			expect(manager.getSessionDir()).toBeUndefined();
			expect(notices.some((notice) => notice.includes("shellPath") && notice.includes("ignored"))).toBe(true);
		} finally {
			session.dispose();
		}
	});
});
