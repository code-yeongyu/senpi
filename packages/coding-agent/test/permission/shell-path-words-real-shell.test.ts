import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeBashCommand } from "../../src/core/extensions/builtin/permission-system/bash-command-segments.ts";
import { extractExternalPaths } from "../../src/core/extensions/builtin/permission-system/external-dir.ts";
import { getShellConfig } from "../../src/utils/shell.ts";
import { withFetchedFacts } from "./path-facts-support.ts";

/** Command lines that print the notes file beside the project folder, as the shell of this system reads them. */
const COMMANDS = [
	"cat ../notes.txt",
	"cat ../notes.txt; date",
	"cat ../notes.txt|cat",
	"cat<../notes.txt",
	"true && cat ../notes.txt && true",
	"(cat ../notes.txt)",
	"{ cat ../notes.txt; }",
	'echo "$(cat ../notes.txt)"',
	"echo `cat ../notes.txt`",
	"cat '../notes.txt'",
	'cat "../notes.txt"',
	"cat ../no'tes'.txt",
	"cat $PWD/../notes.txt",
	"FILE=../notes.txt; cat $FILE",
	"DIR=..; cat $DIR/notes.txt",
	"cd ..; cat notes.txt",
	"cd .. && cat notes.txt",
	"for f in ../notes.txt; do cat $f; done",
	"if true; then cat ../notes.txt; fi",
	"while read -r line; do echo $line; done < ../notes.txt",
	"cat ../{notes,notes}.txt",
	"bash -c 'cat ../notes.txt; date'",
	"echo ../notes.txt | xargs cat",
	"cat sub/../../notes.txt",
	"cat <<EOF\n$(cat ../notes.txt)\nEOF",
	"show() { cat ../notes.txt; }; show",
	"date # the time\ncat ../notes.txt",
	'echo "it\'s"; cat ../notes.txt',
];

describe("the paths and programs of a command line, judged by this system's shell", () => {
	let root = "";
	let cwd = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "shell-judge-")));
		cwd = join(root, "project");
		mkdirSync(join(cwd, "sub"), { recursive: true });
		writeFileSync(join(root, "notes.txt"), "the notes\n");
	});
	afterAll(() => rmSync(root, { force: true, recursive: true }));

	it.each(COMMANDS)("%j", async (command) => {
		const { shell, args, commandTransport } = await getShellConfig();
		const result = spawnSync(shell, commandTransport === "stdin" ? args : [...args, command], {
			cwd,
			encoding: "utf8",
			...(commandTransport === "stdin" ? { input: command } : {}),
		});
		expect(result.stdout).toContain("the notes");
		expect(await withFetchedFacts(() => extractExternalPaths(command, cwd))).not.toEqual([]);
		const rules = analyzeBashCommand(command);
		if (rules.kind === "parsed")
			expect(rules.segments.map(([name]) => name)).toContain(command.includes("read") ? "read" : "cat");
	});
});
