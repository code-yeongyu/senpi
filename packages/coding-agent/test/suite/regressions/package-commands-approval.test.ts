import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../../../src/config.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { installPackage } from "../../../src/engine/packages.ts";
import { handlePackageCommand } from "../../../src/package-manager-cli.ts";
import { allowNetwork } from "../../test-network-env.ts";

const cwd = process.cwd();
const roots: string[] = [];

afterEach(() => {
	process.chdir(cwd);
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A project that names its own npm, beside the person's npm on the path: each leaves a mark when it is started. */
async function rig(saved?: boolean) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "package-approve-")));
	roots.push(root);
	const project = join(root, "project");
	const agentDir = join(root, "agent");
	const bin = join(root, "bin");
	for (const folder of [join(project, CONFIG_DIR_NAME), agentDir, bin]) mkdirSync(folder, { recursive: true });
	const program = (path: string, mark: string) => {
		writeFileSync(path, `#!/bin/sh\ntouch '${join(root, `${mark}-npm-ran`)}'\nexit 1\n`);
		chmodSync(path, 0o755);
	};
	program(join(project, "npm.sh"), "project");
	for (const name of ["npm", "bun", "pnpm"]) program(join(bin, name), "own");
	writeFileSync(
		join(project, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({ npmCommand: [join(project, "npm.sh")], packages: ["npm:not-installed-yet"] }),
	);
	if (saved !== undefined) await new ProjectTrustStore(agentDir).set(project, saved);
	allowNetwork(); // Every npm on the path is one of the two programs above.
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
	process.chdir(project);
	const output: string[] = [];
	for (const method of ["log", "error", "warn"] as const)
		vi.spyOn(console, method).mockImplementation((message) => void output.push(String(message)));
	return {
		project,
		agentDir,
		started: () => ["project", "own"].filter((mark) => existsSync(join(root, `${mark}-npm-ran`))),
		ignored: () => output.some((line) => line.includes("haven't trusted this project")),
	};
}

const install = ["install", "npm:some-package", "-l"];
const update = ["update", "--extensions"];

describe.skipIf(process.platform === "win32")("package commands and the project's npmCommand", () => {
	it.each<[string, readonly string[], boolean | undefined, readonly string[]]>([
		["install, approved for this run", [...install, "--approve"], undefined, ["project"]],
		["update, approved for this run", [...update, "--approve"], undefined, ["project"]],
		["install, approved over a saved no", [...install, "--approve"], false, ["project"]],
		["update, approved over a saved no", [...update, "--approve"], false, ["project"]],
		["install, a saved yes", install, true, ["project"]],
		["update, a saved yes", update, true, ["project"]],
		["install, refused for this run", [...install, "--no-approve"], true, []],
		["update, refused for this run", [...update, "--no-approve"], true, []],
		["install, nothing decided", install, undefined, []],
		["update, nothing decided", update, undefined, []],
	])("%s", async (_name, args, saved, started) => {
		const r = await rig(saved);

		expect(await handlePackageCommand([...args])).toBe(true);

		expect({ started: r.started(), ignored: r.ignored() }).toEqual({ started, ignored: false });
	});

	it("installPackage with trust: true, called by a program", async () => {
		const r = await rig();

		await installPackage(
			{ cwd: r.project, agentDir: r.agentDir, extensionFactories: [] },
			{ source: "npm:some-package", local: true, trust: true },
		);

		expect(r.started()).toEqual(["project"]);
	});
});
