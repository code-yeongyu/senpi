#!/usr/bin/env node
// Decides whether one shell-conformance.yml leg is a full green run. The suite's own exit code is not enough: a run that
// collected nothing, or a filtered one, can also exit 0.
import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";

const { values } = parseArgs({
	options: {
		"check-inputs": { type: "boolean", default: false },
		log: { type: "string" },
		leg: { type: "string" },
		artifact: { type: "string", default: "" },
	},
});

function problem({ leg, artifact, log, "check-inputs": inputsOnly }) {
	if (leg !== "oracle" && leg !== "git-free") return `--leg must be oracle or git-free, got ${leg}`;
	if (leg === "git-free" && !artifact) return "the git-free leg needs an artifact";
	if (inputsOnly) return undefined;
	if (!log) return "--log is required";
	const lines = stripVTControlCharacters(readFileSync(log, "utf8"))
		.split(/\r?\n/)
		.filter((line) => line.startsWith("CONFORMANCE "));
	if (lines.length !== 1) return `expected one CONFORMANCE line, found ${lines.length}`;
	const counts = /^CONFORMANCE leg=(\S+) cases=(\d+) expected=(\d+) passed=(\d+) failed=(\d+)$/.exec(lines[0].trim());
	if (!counts) return `unreadable summary: ${lines[0]}`;
	const [cases, expected, passed, failed] = counts.slice(2).map(Number);
	console.log(`${counts[0]} artifact=${artifact || "self-check"}`);
	if (counts[1] !== leg) return `the log is from leg ${counts[1]}, not ${leg}`;
	if (failed > 0) return `${failed} cases failed`;
	if (cases === 0 || cases !== expected || passed !== expected) return `${passed} of ${expected} cases passed, ${cases} ran`;
	return undefined;
}

const found = problem(values);
if (found) {
	console.error(`shell conformance: ${found}`);
	process.exitCode = 1;
}
