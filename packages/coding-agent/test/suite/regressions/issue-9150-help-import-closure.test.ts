/**
 * senpi#9150 - the CLI help fast path must not pull the full @earendil-works/pi-ai package root.
 *
 * `dist/cli/help-fast-path.js` runs before the engine is imported for `--help --no-extensions`,
 * cached `--help` and cold help. It reaches `cli/args.js` (legacy provider-id rejection) and,
 * through the trust store's file lock, `core/sensitive-output.js` (credential redaction). Both
 * helpers live in leaf modules of `@earendil-works/pi-ai`; importing them through the package
 * root drags the index and its provider/API graph into every help launch.
 *
 * The probe is Node's own loader hook, not a source scan: a deferred `await import(...)` is absent
 * by construction, while either root edge returning - direct or transitive - reappears here.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { probeImportGraph } from "../../helpers/esm-import-graph-probe.ts";
import { assertWorkspaceBuildPrerequisite } from "../../support/workspace-build-prerequisite.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));

// Probed while the file is collected: the assertions read the recorded graph, never the probe's duration (senpi#4880).
const helpGraph = await probeImportGraph(repoRoot, `${repoRoot}/packages/coding-agent/dist/cli/help-fast-path.js`);

/** The only @earendil-works/pi-ai modules the help fast path may load. */
const ALLOWED_PI_AI_MODULES = [
	"/packages/ai/dist/legacy-provider-ids.js",
	"/packages/ai/dist/utils/secret-classifier.js",
	"/packages/ai/dist/utils/secret-lexer.js",
	"/packages/ai/dist/utils/secret-redaction.js",
] as const;

const graphUrls = [...new Set(helpGraph.entries.map((entry) => entry.url))];

describe("CLI help import closure (senpi#9150)", () => {
	it("loads the real help, args and redaction modules without @earendil-works/pi-ai's root or provider graph", () => {
		// Guards the probe itself: the walk must observe the real help module and both helper owners.
		for (const expected of [
			"/packages/coding-agent/dist/cli/help-fast-path.js",
			"/packages/coding-agent/dist/cli/args.js",
			"/packages/coding-agent/dist/core/sensitive-output.js",
			...ALLOWED_PI_AI_MODULES,
		]) {
			expect(
				graphUrls.some((url) => url.endsWith(expected)),
				`the import probe did not reach ${expected}`,
			).toBe(true);
		}

		const piAiUrls = graphUrls.filter((url) => /\/packages\/ai\/dist\//u.test(url));
		expect(
			piAiUrls.filter((url) => url.endsWith("/packages/ai/dist/index.js")),
			"the help fast path resolves the @earendil-works/pi-ai package root",
		).toEqual([]);
		const outsideAllowlist = piAiUrls.filter(
			(url) => !ALLOWED_PI_AI_MODULES.some((allowed) => url.endsWith(allowed)),
		);
		expect(
			outsideAllowlist.map((url) => url.replace(repoRoot, "")),
			"the help fast path reaches @earendil-works/pi-ai modules outside the leaf helper closure",
		).toEqual([]);
	});
});
