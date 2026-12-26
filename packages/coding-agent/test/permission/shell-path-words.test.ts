import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeBashCommand } from "../../src/core/extensions/builtin/permission-system/bash-command-segments.ts";
import { rulesForPreset } from "../../src/core/extensions/builtin/permission-system/config.ts";
import { evaluate } from "../../src/core/extensions/builtin/permission-system/evaluate.ts";
import { extractExternalPaths } from "../../src/core/extensions/builtin/permission-system/external-dir.ts";
import { createBuiltinParserRegistry } from "../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import { shellPathWords } from "../../src/core/extensions/builtin/permission-system/shell-path-words.ts";
import { withFetchedFacts } from "./path-facts-support.ts";

describe("shellPathWords reads words the way the shell does", () => {
	const cwd = process.platform === "win32" ? "C:/work/project" : "/work/project";
	it.each([
		["cp a.txt b.txt", ["cp", "a.txt", "b.txt"]],
		["sort<in.txt>out.txt", ["sort", "in.txt", "out.txt"]],
		["make lint&&make test;date|wc", ["make", "lint", "test", "date", "wc"]],
		["cat 'one two.txt' three\\ four.txt", ["cat", "one two.txt", "three four.txt"]],
		["cat 'a;b.txt' \"c|d.txt\"", ["cat", "a;b.txt", "c|d.txt"]],
		["cat no'te'\"s\".txt", ["cat", "notes.txt"]],
		["echo $(cat list.txt)", ["cat", "list.txt", "echo", "$(cat list.txt)"]],
		["NAME=value tool --out=dist/a", ["NAME=value", "value", "tool", "dist/a"]],
		["bash -c 'cat a.txt;date'", ["bash", "cat a.txt;date", "cat", "a.txt", "date"]],
		["ls {a,b}.txt", ["ls", "a.txt", "b.txt"]],
		["cat $'tab\\x2dname.txt'", ["cat", "tab-name.txt"]],
		["tool 2>/dev/null </dev/stdin", ["tool"]],
	])("%s", (command, expected) => {
		expect(shellPathWords(command, cwd).sort()).toEqual([...expected].sort());
	});

	it.each([
		["tool --out=/data/x", "/data/x"],
		["tool -C/data", "/data"],
		["tool @/data/x", "/data/x"],
		["DATA=/data/x tool", "/data/x"],
		["LIST=lib:/data/x tool", "/data/x"],
		["tool file:///data/x", "/data/x"],
		["tool $PWD/../x", `${cwd}/../x`],
		["tool ~+/../x", `${cwd}/../x`],
	])("finds the path inside a word: %s", (command, expected) => {
		expect(shellPathWords(command, cwd)).toContain(expected);
	});

	it.each([
		"npm test 2>&1 | tail -5",
		"git log --oneline -5 && git status --short",
		"grep -rn 'TODO' src | wc -l",
		"cut -d/ -f1 list.txt; awk -F/ '{print $1}' list.txt",
		'for f in src/*.ts; do wc -l "$f"; done',
		"out=dist; mkdir -p $out/lib && cp src/a.ts $out/lib/",
		"node -e 'console.log(1 / 2)' > /dev/null 2>&1",
		"git diff HEAD~1 -- src/a.ts",
		"curl -s https://example.com/a/b | head -1",
		"if [ -f package.json ]; then npm run build; fi",
		"cat <<EOF > notes.txt\nsee the docs\nEOF",
		"NODE_ENV=test npx vitest run test/a.test.ts --reporter=dot",
	])("names nothing outside the folder: %s", (command) => {
		expect(extractExternalPaths(command, cwd)).toEqual([]);
	});

	it.each([
		["tool 'C:\\data\\x'", ["tool", "C:\\data\\x"]],
		["tool C:/data/x", ["tool", "C:/data/x"]],
		["tool --out=C:/data/x", ["tool", "C:/data/x"]],
		["tool -IC:/data/x", ["tool", "C:/data/x"]],
		["X=a:'C:\\b' tool", ["X=a:C:\\b", "a:C:\\b", "a", "C:\\b", "tool"]],
		["LIST=C:/a:/data tool", ["LIST=C:/a:/data", "C:/a:/data", "C:/a", "/data", "tool"]],
		["tool 'C:..\\x'", ["tool", "C:..\\x", "C", "..\\x"]],
		["tool '\\\\host\\share\\x'", ["tool", "\\\\host\\share\\x"]],
		['tool "\\bword\\b" src', ["tool", "src"]],
	])("on Windows: %s", (command, expected) => {
		expect(shellPathWords(command, "C:/work/project", "win32").sort()).toEqual([...expected].sort());
	});

	it("takes a letter before a colon as a list item elsewhere", () => {
		expect(shellPathWords("LIST=c:/data tool", "/work/project", "linux")).toContain("/data");
	});

	it("reads a long command in time", () => {
		const command = `${"tool a.txt; ".repeat(5000)}cat /data/x`;
		expect(shellPathWords(command, cwd)).toContain("/data/x");
	});
});

it.each([
	["tool one 'two' \"three\"", ["tool", "one", "two", "three"]],
	["tool $'one' $\"two\"", ["tool", "one", "two"]],
	["to'ol' o\\ne", ["tool", "one"]],
	["{out}>log.txt tool one", ["tool", "one"]],
])("the words of a command for the rules: %s", (command, words) => {
	expect(analyzeBashCommand(command)).toEqual({ kind: "parsed", segments: [words] });
});

describe("a shell command that names a path outside the folder", () => {
	const registry = createBuiltinParserRegistry();
	let root = "";
	let cwd = "";
	let outside = "";

	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "shell-path-words-")));
		cwd = join(root, "project");
		outside = join(root, "outside.txt");
		mkdirSync(cwd);
		writeFileSync(outside, "x");
		symlinkSync(outside, join(cwd, "linked"));
	});
	afterAll(() => rmSync(root, { force: true, recursive: true }));

	const calls = [
		["bash", "command"],
		["bash_input", "input"],
		["monitor", "command"],
	] as const;
	const presets = [
		["full-access", "allow"],
		["workspace", "ask"],
		["accept-edits", "ask"],
		["auto", "ask"],
		["read-only", "ask"],
		["ask", "ask"],
	] as const;

	it.each(calls.flatMap(([tool, key]) => presets.map(([preset, action]) => [tool, preset, action, key] as const)))(
		"%s under %s: %s",
		async (tool, preset, action, key) => {
			const requests = await withFetchedFacts(() => registry.parse(tool, { [key]: `wc<"${outside}"` }, cwd));
			const external = requests.find((request) => request.permission === "external_directory");
			expect(external?.patterns).toEqual([outside]);
			expect(evaluate("external_directory", outside, rulesForPreset(preset)).action).toBe(action);
		},
	);

	it("one always answer for a folder covers every way to write it", async () => {
		const ask = async (command: string) =>
			(await withFetchedFacts(() => registry.parse("bash", { command }, cwd))).find(
				(request) => request.permission === "external_directory",
			);
		const answered = (await ask(`wc "${outside}"`))?.always ?? [];
		const service = new PermissionService(
			[],
			answered.map((pattern) => ({ permission: "external_directory", pattern, action: "allow" as const })),
		);
		for (const command of [
			`wc<"${outside}"`,
			`date;wc "${outside}"|sort`,
			`FILE="${outside}" date`,
			`date>"${outside}"`,
		]) {
			const patterns = (await ask(command))?.patterns ?? [];
			expect(patterns, command).toEqual([outside]);
			const decision = await withFetchedFacts((facts) =>
				service.dispatchDecision("external_directory", patterns[0] ?? "", { facts }),
			);
			expect(decision.action, command).toBe("allow");
		}
	});

	it("remembers the root only as itself", async () => {
		const requests = await withFetchedFacts(() => registry.parse("bash", { command: "ls /" }, cwd));
		expect(requests.find((request) => request.permission === "external_directory")?.always).toEqual([
			parse(resolve("/")).root === "/" ? "/" : expect.stringMatching(/^(?:[A-Za-z]:)?\\$/),
		]);
	});

	it.each(["ls /*", "ls /?", "ls ../*/x"])("remembers nothing for a folder that is a pattern: %s", async (command) => {
		const requests = await withFetchedFacts(() => registry.parse("bash", { command }, cwd));
		expect(requests.find((request) => request.permission === "external_directory")?.always).toEqual([]);
	});

	it("asks for a command it cannot read to the end", async () => {
		const requests = await withFetchedFacts(() => registry.parse("bash", { command: "cat notes/a.txt 'open" }, cwd));
		expect(requests.find((request) => request.permission === "external_directory")?.always).toEqual([
			parse(resolve("/")).root === "/" ? "/" : expect.stringMatching(/^(?:[A-Za-z]:)?\\$/),
		]);
	});

	it("names the file behind a link in the folder", async () => {
		const requests = await withFetchedFacts(() => registry.parse("bash", { command: "wc linked" }, cwd));
		expect(requests.find((request) => request.permission === "external_directory")?.patterns).toEqual([outside]);
	});
});
