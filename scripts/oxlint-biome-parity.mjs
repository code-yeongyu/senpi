#!/usr/bin/env node
// Bun loads the ported rules. The independent Biome 2.5.14 verdicts are historical fixtures:
// never refresh them from the implementation under test or download another linter at runtime.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const parityDir = join(root, "scripts", "oxlint", "parity");
export const verdictsPath = join(parityDir, "biome-verdicts.json");
export const PORTS = {
	"biome-port/no-implicit-any-let": { corpus: "no-implicit-any-let" },
	"biome-port/no-string-case-mismatch": { corpus: "no-string-case-mismatch" },
	"senpi/model-type-comparison": { corpus: "model-type-comparison" },
};

// A lint root under the OS temp dir holding a copy of the repo's oxlint config beside the real plugins.
// A corpus placed at packages/coding-agent/src inside it is linted exactly like an in-scope source file,
// while a directory inside the real packages/*/src would race every scripts test that walks that tree (#5305).
export const parityFixtureRoot = () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "oxlint-biome-parity-")));
	copyFileSync(join(root, ".oxlintrc.json"), join(dir, ".oxlintrc.json"));
	symlinkSync(join(root, "scripts"), join(dir, "scripts"), "dir");
	return dir;
};

// Lines the repo's oxlint config flags for `rule` when `corpus` is linted as an in-scope .ts file.
export const oxlintLines = (rule, corpus) => {
	const dir = parityFixtureRoot();
	try {
		const file = join(dir, "packages", "coding-agent", "src", "oxlint-biome-parity", "corpus.ts");
		mkdirSync(join(file, ".."), { recursive: true });
		copyFileSync(join(parityDir, `${corpus}.corpus`), file);
		const result = spawnSync("bun", ["lint", "--no-script", "-c", ".oxlintrc.json", "-f", "json", file], {
			cwd: dir,
			encoding: "utf8",
			shell: process.platform === "win32",
		});
		const code = rule.replace(/^([^/]+)\/(.+)$/, "$1($2)");
		const lines = JSON.parse(result.stdout)
			.diagnostics.filter((diagnostic) => diagnostic.code === code)
			.flatMap((diagnostic) => diagnostic.labels.map((label) => label.span.line));
		return [...new Set(lines)].sort((left, right) => left - right);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--update")) {
		throw new Error("The historical parity verdicts are read-only; --update is no longer supported.");
	}
	const verdicts = JSON.parse(readFileSync(verdictsPath, "utf8"));
	let differs = false;
	for (const [rule, port] of Object.entries(PORTS)) {
		const biome = verdicts.rules[rule];
		const oxlint = oxlintLines(rule, port.corpus);
		const same = JSON.stringify(biome) === JSON.stringify(oxlint);
		differs ||= !same;
		console.log(`${same ? "same" : "DIFFERENT"} ${rule}: Biome ${JSON.stringify(biome)} oxlint ${JSON.stringify(oxlint)}`);
	}
	process.exitCode = differs ? 1 : 0;
}
