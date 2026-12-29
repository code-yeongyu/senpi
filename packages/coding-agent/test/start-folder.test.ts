import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findOwnFolder, isStartFlag, type OwnFolderStart, startIn, startInOwnFolder } from "../src/start-folder.ts";
import { runtimeExecArgv } from "../src/utils/runtime-exec-argv.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** An entry that begins like ours and prints where it works and what of the hand-over is left. */
function program(): { entry: string; own: string; work: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "start-folder-")));
	roots.push(root);
	const own = join(root, "own");
	const work = join(root, "work");
	mkdirSync(own);
	mkdirSync(work);
	const entry = join(own, "cli.js");
	writeFileSync(
		entry,
		`import ${JSON.stringify(resolve(import.meta.dirname, "..", "src", "valid-cwd.ts"))};
const left = Object.keys(process.env).filter((name) => name.startsWith("SENPI_START_"));
console.log(JSON.stringify({ cwd: process.cwd(), left, home: process.env.HOME === process.cwd() }));`,
	);
	writeFileSync(join(own, "package.json"), '{"type":"module"}');
	return { entry, own, work };
}

function started() {
	const made = program();
	return { ...made, ...startInOwnFolder("bun", [made.entry], { cwd: made.work, env: process.env }) };
}

function run(start: OwnFolderStart) {
	const result = spawnSync("bun", start.args, { ...start.options, encoding: "utf8" });
	return { ...JSON.parse(result.stdout), stderr: result.stderr };
}

describe("a start on Bun", () => {
	it("begins in the program's own folder and works in the caller's", () => {
		const { entry, own, work } = program();

		const start = startInOwnFolder("bun", [entry], { cwd: work, env: process.env });

		expect(start.options.cwd).toBe(own);
		expect(start.args).toEqual(["--no-env-file", entry]);
		expect(run(start)).toMatchObject({ cwd: work, left: [] });
	});

	it("recognizes its folder under another spelling", () => {
		const { args, options, work } = started();
		const link = join(work, "..", "link");
		symlinkSync(options.cwd ?? "", link, "junction");
		const spellings = [link, ...(process.platform === "win32" ? [link.toUpperCase()] : [])];

		for (const spelling of spellings)
			expect(
				run({ args, options: { cwd: spelling, env: { ...options.env, SENPI_START_OWN_FOLDER: spelling } } }),
			).toMatchObject({ cwd: work, left: [], stderr: "" });
	});

	it("says so when it stays in the program's folder", () => {
		const { args, options, own, work } = started();

		const result = run({ args, options: { cwd: own, env: { ...options.env, SENPI_START_OWN_FOLDER: work } } });

		expect(result).toMatchObject({ cwd: own, left: [] });
		expect(result.stderr).toContain("could not be taken over");
	});

	it("does not move a later process that inherited the hand-over", () => {
		const { entry, work } = program();
		const other = program();
		const { args, options } = startInOwnFolder("bun", [entry], { cwd: work, env: process.env });

		expect(run({ args, options: { cwd: other.work, env: options.env } })).toMatchObject({
			cwd: other.work,
			left: [],
		});
	});

	it.skipIf(process.platform === "win32")("continues from home, and says so, when the caller's folder is gone", () => {
		const { entry, own, work } = program();
		const start = startInOwnFolder("bun", [entry], { cwd: work, env: { ...process.env, HOME: join(own, "..") } });
		rmSync(work, { recursive: true });

		const result = run(start);

		expect(result).toMatchObject({ home: true, left: [] });
		expect(result.stderr).toContain("continuing from");
	});

	it("names the shipped runtime config file once and keeps the person's own flags", () => {
		const { entry, own, work } = program();
		const config = join(own, "runtime-config.toml");
		writeFileSync(config, "");
		const once = startInOwnFolder("bun", ["--smol", entry, "-p", "hi"], { cwd: work, env: {} });

		expect(once.args).toEqual(["--smol", "--no-env-file", `--config=${config}`, entry, "-p", "hi"]);
		expect(startInOwnFolder("bun", once.args, { cwd: work, env: {} }).args).toEqual(once.args);
		expect(once.args.filter(isStartFlag)).toHaveLength(2);
		expect(runtimeExecArgv(["--smol", "--no-env-file", `--config=${config}`], true)).toEqual(["--smol"]);
	});

	it("is the same start when the folder was looked up before", async () => {
		const { entry, own, work } = program();
		const options = { cwd: work, env: { A: "1" } };
		const args = ["--smol", entry, "-p", "hi"];
		for (const shipped of [false, true]) {
			if (shipped) writeFileSync(join(own, "runtime-config.toml"), "");
			expect(startIn(await findOwnFolder("bun", args), args, options)).toEqual(
				startInOwnFolder("bun", args, options),
			);
		}
		expect(startIn(await findOwnFolder("/usr/bin/node", args), args, options)).toEqual({ args, options });
	});

	it("leaves every other start as it is", () => {
		const { entry, work } = program();
		const options = { cwd: work, env: { A: "1" } };

		for (const [command, args] of [
			["/usr/bin/node", [entry]],
			["bun", [join(work, "server.js")]],
			["bun", ["cli.js"]],
		] as const)
			expect(startInOwnFolder(command, args, options)).toEqual({ args, options });
	});
});
