import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8"));
const configure = workflow.jobs.stamp.steps.find((step) => step.name === "Configure git identity");
const commands = new URL("./release-commands.mjs", import.meta.url).href;
const maintainer = "YeonGyu-Kim <code.yeon.gyu@gmail.com>";
const bot = "Dori <369282262+doribot-ai@users.noreply.github.com>";

// #8733: run the real workflow step and commit commands against disposable refs, without pushing.
for (const actor of ["doribot-ai", "manual-maintainer"]) {
	for (const pinned of [false, true]) {
		test(`stamp and main reconciliation: ${actor}, pinned=${pinned}`, () => {
			const cwd = mkdtempSync(join(tmpdir(), "release-identity-"));
			const env = {
				HOME: cwd,
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GITHUB_ACTOR: actor,
				SENPI_DEFER_RELEASE_PUSH: workflow.jobs.stamp.steps.find((step) => step.name === "Run release").env
					.SENPI_DEFER_RELEASE_PUSH,
			};
			const run = (bin, ...args) => execFileSync(bin, args, { cwd, env, encoding: "utf8" }).trim();
			const git = (...args) => run("git", ...args);
			try {
				git("init", "-q", "-b", "main");
				run("bash", "-eu", "-c", configure.run);
				git("commit", "-q", "--allow-empty", "-m", "base");
				git("branch", "later");
				git("switch", "-q", "later");
				git("commit", "-q", "--allow-empty", "-m", "later");
				git("switch", "-q", "main");
				run("node", "--input-type=module", "-e", `
					import { runCommand, gitCommit } from ${JSON.stringify(commands)};
					import { writeFileSync } from "node:fs";
					for (const message of ["release: v2026.12.15", "Add [Unreleased] section for next cycle"]) {
						writeFileSync("version", message);
						runCommand("git", ["add", "version"]);
						gitCommit(message, false);
					}
					runCommand("git", ["merge", "--no-edit", ...(${pinned} ? ["--no-commit"] : []), "later"]);
					if (${pinned}) runCommand("git", ["commit", "--no-edit"]);
				`);
				assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "later"));
				for (const ref of ["HEAD", "HEAD^1", "HEAD^1^1"]) {
					const author = actor === "doribot-ai" ? bot : maintainer;
					assert.equal(git("show", "-s", "--format=%an <%ae>", ref), author);
					assert.equal(git("show", "-s", "--format=%cn <%ce>", ref), author);
					const body = git("show", "-s", "--format=%B", ref);
					const trailers = body.split("\n").filter((line) => line.startsWith("Co-authored-by:"));
					assert.deepEqual(trailers, actor === "doribot-ai" ? [`Co-authored-by: ${maintainer}`] : []);
					if (trailers.length) assert.equal(body.split("\n").at(-1), trailers[0]);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}
}
