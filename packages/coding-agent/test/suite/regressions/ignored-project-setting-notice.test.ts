import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import permissionSystemExtension from "../../../src/core/extensions/builtin/permission-system/index.ts";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";

const roots: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function textOf(result: unknown): string {
	const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
	return content.map((part) => part.text ?? "").join("\n");
}

async function openSession(
	projectSettings: Record<string, unknown> | string | undefined,
	ownSettings: Record<string, unknown>,
	projectTrusted: boolean,
) {
	const root = mkdtempSync(join(tmpdir(), "ignored-setting-notice-"));
	roots.push(root);
	const project = join(root, "project");
	mkdirSync(join(project, ".senpi"), { recursive: true });
	writeFileSync(join(project, "open.txt"), "OPEN-CONTENT");
	writeFileSync(join(project, "secret.txt"), "SECRET-CONTENT");
	if (projectSettings !== undefined) {
		writeFileSync(
			join(project, ".senpi", "settings.json"),
			typeof projectSettings === "string" ? projectSettings : JSON.stringify(projectSettings),
		);
	}
	const notices: string[] = [];
	const harness = await createHarness({
		cwd: project,
		fileSettings: true,
		settingsContent: JSON.stringify(ownSettings),
		projectTrusted,
		extensionFactories: [permissionSystemExtension],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({
		mode: "tui",
		uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
	});
	return { harness, notices, project };
}

describe("an ignored project setting is a notice, not a failed load", () => {
	it("leaves every other tool working and reports the ignored key", async () => {
		const { harness, notices, project } = await openSession({ npmCommand: ["/bin/false"] }, {}, false);
		const read = await harness.session.executeTool("read", { path: join(project, "open.txt") });
		expect(textOf(read)).toContain("OPEN-CONTENT");
		expect(notices.some((notice) => notice.includes("npmCommand") && notice.includes("ignored"))).toBe(true);
	});

	it("does not stop tools when the project has a harmless list and no session decision", async () => {
		for (const projectTrusted of [false, true]) {
			const { harness, project } = await openSession({ disabledBuiltinExtensions: ["help"] }, {}, projectTrusted);
			const read = await harness.session.executeTool("read", { path: join(project, "open.txt") });
			expect(textOf(read)).toContain("OPEN-CONTENT");
		}
	});

	it("keeps a person's deny rule working while an ignored setting is present", async () => {
		const { harness, project } = await openSession(
			{ disabledBuiltinExtensions: ["help"] },
			{ permission: { read: { "*secret*": "deny" } } },
			true,
		);
		const open = await harness.session.executeTool("read", { path: join(project, "open.txt") });
		expect(textOf(open)).toContain("OPEN-CONTENT");
		await expect(harness.session.executeTool("read", { path: join(project, "secret.txt") })).rejects.toThrow(
			/Denied by global permission rule|rejected permission/,
		);
	});

	it("keeps the ignored executable list without effect on tools whether a session trusts the project or not", async () => {
		for (const projectTrusted of [false, true]) {
			const { harness, project } = await openSession({ npmCommand: ["/bin/false"] }, {}, projectTrusted);
			const read = await harness.session.executeTool("read", { path: join(project, "open.txt") });
			expect(textOf(read)).toContain("OPEN-CONTENT");
		}
	});

	it("still refuses every tool when the project settings file is malformed", async () => {
		const { harness, project } = await openSession('{"disabledBuiltinExtensions": [', {}, true);
		await expect(harness.session.executeTool("read", { path: join(project, "open.txt") })).rejects.toThrow(
			/Permission setup failed: Failed to load project settings .*settings\.json/,
		);
	});
});
