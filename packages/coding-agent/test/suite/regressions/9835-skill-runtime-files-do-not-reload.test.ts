import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { createConfigReloadHarness } from "../config-reload-harness.ts";

// senpi#9835: a skill that wrote a log line into its own folder reloaded every open session.
afterEach(() => vi.useRealTimers());

function put(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

/** A session with a configured skills folder and a project folder without skills. */
async function sessionWith(setUp: (skills: string) => void, configured = "skills") {
	const agent = await mkdtempDisposable(join(tmpdir(), "senpi-9835-"));
	const agentDir = realpathSync(agent.path);
	const skills = join(agentDir, configured);
	setUp(skills);
	put(join(agentDir, "settings.json"), JSON.stringify({ skills: [skills] }));
	const rig = await createConfigReloadHarness(agentDir);
	vi.useFakeTimers();
	return {
		...rig,
		agentDir,
		skills,
		projectConfig: join(rig.harness.tempDir, CONFIG_DIR_NAME),
		async [Symbol.asyncDispose]() {
			await rig.harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
			rig.harness.cleanup();
			await agent.remove();
		},
	};
}

const demo = (skills: string) => {
	put(join(skills, "demo", "SKILL.md"), "---\nname: demo\n---\n");
	put(join(skills, "demo", "logs", "run.log"), "one\n");
	put(join(skills, "demo", "references", "guide.md"), "guide\n");
};

describe("files a skill keeps beside its SKILL.md (senpi#9835)", () => {
	it("reload nothing when they change, appear or go", async () => {
		await using rig = await sessionWith(demo);
		const folder = join(rig.skills, "demo");

		put(join(folder, "logs", "run.log"), "one\ntwo\n");
		await rig.notify(join(folder, "logs"), "run.log");
		put(join(folder, "references", "guide.md"), "changed\n");
		await rig.notify(join(folder, "references"), "guide.md");
		put(join(folder, "state.json"), "{}");
		await rig.notify(folder, "state.json");
		put(join(folder, "cache", "x.md"), "x");
		await rig.notify(folder, "cache");
		rmSync(join(folder, "logs"), { recursive: true });
		await rig.notify(folder, "logs");

		expect(rig.reloads).toEqual([]);
	});

	it.each([
		["demo", "SKILL.md"],
		["", "root-skill.md"],
		["", ".gitignore"],
		["demo", ".ignore"],
		["", ".fdignore"],
	])("still reloads once when %s/%s is written", async (folder, name) => {
		await using rig = await sessionWith(demo);

		put(join(rig.skills, folder, name), "changed\n");
		await rig.notify(join(rig.skills, folder), name);

		expect(rig.reloads).toEqual([true]);
	});

	it("still reloads once when a skill's folder is removed, and when a new skill arrives", async () => {
		await using removed = await sessionWith(demo);
		rmSync(join(removed.skills, "demo"), { recursive: true });
		await removed.notify(removed.skills, "demo");
		expect(removed.reloads).toEqual([true]);
		vi.useRealTimers();

		await using added = await sessionWith(demo);
		put(join(added.skills, "second", "SKILL.md"), "---\nname: second\n---\n");
		await added.notify(added.skills, "second");
		expect(added.reloads).toEqual([true]);
	});
});

describe("a file directly in the extensions folder (senpi#9835)", () => {
	it.each([
		["notes.md", []],
		["tool.ts", [true]],
	])("reloads only when the loader reads it: %s", async (name, expected) => {
		await using rig = await sessionWith((skills) => put(join(dirname(skills), "extensions", "kept.ts"), ""));
		const extensions = join(rig.agentDir, "extensions");

		put(join(extensions, name), "export default () => {};\n");
		await rig.notify(extensions, name);

		expect(rig.reloads).toEqual(expected);
	});
});

describe("a skills folder that appears (senpi#9835)", () => {
	it.each([
		{ name: "a project's, with only a log in it", nested: false },
		{ name: "a configured one, two folders deep", nested: true },
	])("reloads nothing until it holds a skill: $name", async ({ nested }) => {
		await using rig = await sessionWith(() => {}, nested ? join("outer", "skills") : "unused");
		if (!nested) {
			mkdirSync(rig.projectConfig);
			await rig.notify(rig.harness.tempDir, CONFIG_DIR_NAME);
		}
		const parent = nested ? join(rig.agentDir, "outer") : rig.projectConfig;
		if (nested) {
			mkdirSync(parent);
			await rig.notify(rig.agentDir, "outer");
		}
		put(join(parent, "skills", "demo", "run.log"), "one\n");
		await rig.notify(parent, "skills");
		expect(rig.reloads).toEqual([]);

		put(join(parent, "skills", "demo", "SKILL.md"), "---\nname: demo\n---\n");
		await rig.notify(join(parent, "skills", "demo"), "SKILL.md");
		expect(rig.reloads).toEqual([true]);
	});
});
