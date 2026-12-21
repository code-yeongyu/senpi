/**
 * The release's logging and its git and subprocess calls (moved out of `release.mjs`, senpi#6642). Every function
 * here honours `dryRun` by printing what it would run; a failed capture exits the release, a failed command throws.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { captureOutput } from "./release-capture.mjs";

export function log(message) {
	process.stdout.write(`[release] ${message}\n`);
}

export function dryRunLog(message) {
	process.stdout.write(`[dry-run] ${message}\n`);
}

export function captureCommand(bin, args) {
	try {
		return captureOutput(bin, args);
	} catch (err) {
		const message = err && typeof err === "object" && "message" in err ? err.message : String(err);
		process.stderr.write(`[release] error: ${bin} ${args.join(" ")} failed: ${message}\n`);
		process.exit(1);
	}
}

// The stamp imports this module before switching to a pinned tree. Cover the release,
// next-cycle and merge-back commits, without changing local or manual dispatches.
function stampArgs(bin, args) {
	if (bin !== "git" || process.env.SENPI_DEFER_RELEASE_PUSH !== "1" || process.env.GITHUB_ACTOR !== "doribot-ai") {
		return args;
	}
	const trailer = "Co-authored-by: YeonGyu-Kim <code.yeon.gyu@gmail.com>";
	if (args[0] === "commit") return [...args, "--trailer", trailer];
	// A pinned merge uses --no-commit followed by commit --no-edit. Only the
	// unpinned path creates the merge commit in the merge command itself.
	if (args[0] === "merge" && !args.includes("--no-commit")) {
		return [...args, "-m", `Merge main into the release\n\n${trailer}`];
	}
	return args;
}

export function runCommand(bin, args, extraEnv) {
	try {
		execFileSync(
			bin,
			stampArgs(bin, args),
			extraEnv ? { stdio: "inherit", env: { ...process.env, ...extraEnv } } : { stdio: "inherit" },
		);
	} catch (err) {
		const message = err && typeof err === "object" && "message" in err ? err.message : String(err);
		throw new Error(`${bin} ${args.join(" ")} failed: ${message}`, { cause: err });
	}
}

export function stageChangedFiles(dryRun) {
	if (dryRun) {
		dryRunLog("git add -- <changed files>");
		return;
	}
	const output = captureCommand("git", ["ls-files", "-m", "-o", "-d", "--exclude-standard"]);
	const paths = [
		...new Set(
			output
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean),
		),
	];
	if (paths.length === 0) {
		log("no changed files to stage");
		return;
	}
	log(`git add ${paths.length} changed file(s)`);
	runCommand("git", ["add", "--", ...paths]);
}

export function gitCommit(message, dryRun) {
	if (dryRun) {
		dryRunLog(`git commit -m ${JSON.stringify(message)}`);
		return;
	}
	log(`git commit -m ${JSON.stringify(message)}`);
	runCommand("git", ["commit", "-m", message]);
}

export function gitTag(version, dryRun) {
	const tag = `v${version}`;
	if (dryRun) {
		dryRunLog(`git tag ${tag}`);
		return;
	}
	log(`git tag ${tag}`);
	runCommand("git", ["tag", tag]);
}

export function gitPush(refspec, dryRun) {
	if (dryRun) {
		dryRunLog(`git push origin ${refspec}`);
		return;
	}
	// The stamp step has read-only credentials. Only its following push step receives the automation token.
	if (process.env.SENPI_DEFER_RELEASE_PUSH === "1") {
		const output = process.env.GITHUB_OUTPUT;
		if (!output) throw new Error("Deferring a release push requires GITHUB_OUTPUT");
		const kind = refspec.startsWith("v") ? "tag" : "branch";
		appendFileSync(output, `${kind}=${refspec}\n`);
		log(`prepared ${kind} ${refspec} for the push step`);
		return;
	}
	log(`git push origin ${refspec}`);
	runCommand("git", ["push", "origin", refspec]);
}

export function gitPushAtomic(branch, tag, dryRun) {
	if (dryRun) {
		dryRunLog(`git push --atomic origin ${branch} ${tag}`);
		return;
	}
	if (process.env.SENPI_DEFER_RELEASE_PUSH === "1") {
		const output = process.env.GITHUB_OUTPUT;
		if (!output) throw new Error("Deferring a release push requires GITHUB_OUTPUT");
		appendFileSync(output, `branch=${branch}\ntag=${tag}\n`);
		log(`prepared branch ${branch} and tag ${tag} for the atomic push step`);
		return;
	}
	log(`git push --atomic origin ${branch} ${tag}`);
	runCommand("git", ["push", "--atomic", "origin", branch, tag]);
}

export function pushAtomicWithRetry({ branch, tag, dryRun, fetchAndResync, attempts = 2, push = gitPushAtomic }) {
	if (dryRun) {
		push(branch, tag, true);
		return;
	}
	let lastError;
	for (let attempt = 0; attempt <= attempts; attempt++) {
		try {
			push(branch, tag, false);
			return;
		} catch (error) {
			lastError = error;
			if (attempt === attempts) throw error;
			fetchAndResync(attempt + 1);
		}
	}
	throw lastError;
}
