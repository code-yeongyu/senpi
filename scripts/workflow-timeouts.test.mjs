#!/usr/bin/env node

// Every job carries a timeout (senpi#3457): GitHub's default is 360 minutes, so a hung step without a cap holds its
// runner, and a whole release or CI run, for six hours. Each cap comes from the job's measured durations plus margin;
// the comment above it names the measurement.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();

test("every job that runs steps has a timeout-minutes", () => {
	const missing = [];
	for (const file of files) {
		const { jobs } = parse(readFileSync(new URL(file, workflowDir), "utf8"));
		for (const [name, job] of Object.entries(jobs)) {
			// A reusable-workflow call has no runner of its own; its jobs are checked in their own file.
			if (job.uses) continue;
			const cap = job["timeout-minutes"];
			if (!(typeof cap === "number" && cap > 0) && !(typeof cap === "string" && /^\$\{\{.+\}\}$/s.test(cap))) missing.push(`${file}#${name}`);
		}
	}
	assert.deepEqual(missing, [], "jobs without timeout-minutes");
});
