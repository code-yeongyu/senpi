import { relative } from "node:path";
import { main } from "knip";
import { createOptions } from "knip/session";
import { IssueCollector } from "../node_modules/knip/dist/IssueCollector.js";
import { ProjectPrincipal } from "../node_modules/knip/dist/ProjectPrincipal.js";
import { WorkspaceWorker } from "../node_modules/knip/dist/WorkspaceWorker.js";

// The entry-export probe table, taken from knip's own resolved entries (senpi#4421).
//
// knip 6.56 has no public API that returns its resolved entry files, and `knip --debug` logs only the entries it finds
// by glob, not the files it resolves from package.json scripts, workflow `run:` lines or tool configs. So this runs
// knip's public `main` once and records every file knip adds through ProjectPrincipal#recordEntryPath, tagged by how
// knip added it:
//   "entry"     a workspace's configured `entry` list (glob with skipExportsAnalysis: false)
//   "resolved"  a file knip resolved from a command or a tool config while reading workspaces (before the workspace
//               starts gathering glob entries: `node scripts/x.mjs`, `--import ./setup.mjs`, a vitest setupFiles path, ...)
//   "plugin"    a plugin convention whose exports knip never checks (test files, framework files)
//   "default"   package.json entries, declaration files and plugin config files
//   "graph"     a file found while walking imports (worker URLs, spawned fixtures, import globs)
// The table is every "entry" and "resolved" file: knip must export-check each of them. `exportsIgnored` is knip's own
// IssueCollector#shouldIgnoreIssue(file, "exports") under the same config: a file-level baseline ignore hides every
// export issue in that file, so a probe there cannot be reported.

export async function knipEntryTable(cwd) {
	const kinds = new Map();
	const proto = ProjectPrincipal.prototype;
	const original = { recordEntryPath: proto.recordEntryPath, init: proto.init };
	const worker = WorkspaceWorker.prototype;
	const workspaceMethods = { init: worker.init, getEntryFilePatterns: worker.getEntryFilePatterns };
	const originalSetIgnoreIssues = IssueCollector.prototype.setIgnoreIssues;
	let collector;
	IssueCollector.prototype.setIgnoreIssues = function (ignoreIssues) {
		collector = this;
		return originalSetIgnoreIssues.call(this, ignoreIssues);
	};
	// Knip now records both command inputs and glob matches directly, without addEntryPaths.
	// Both can skip export analysis, so distinguish them by each workspace's resolution phase.
	let phase = "default";
	let principal;
	worker.init = function (...args) {
		phase = "resolved";
		return workspaceMethods.init.apply(this, args);
	};
	worker.getEntryFilePatterns = function (...args) {
		phase = "glob";
		return workspaceMethods.getEntryFilePatterns.apply(this, args);
	};
	proto.init = function (...args) {
		phase = "graph";
		return original.init.apply(this, args);
	};
	proto.recordEntryPath = function (filePath, options) {
		principal = this;
		original.recordEntryPath.call(this, filePath, options);
		const file = relative(cwd, filePath);
		if (!kinds.has(file)) kinds.set(file, new Set());
		const kind = phase !== "glob" ? phase : !options ? "default" : options.skipExportsAnalysis ? "plugin" : "entry";
		kinds.get(file).add(kind);
	};
	let results;
	try {
		results = await main(await createOptions({ cwd, args: {} }));
	} finally {
		Object.assign(proto, original);
		Object.assign(worker, workspaceMethods);
		IssueCollector.prototype.setIgnoreIssues = originalSetIgnoreIssues;
	}
	const entries = [...kinds].map(([file, set]) => ({
		file,
		kinds: [...set].sort(),
		exportsAnalyzed: !principal.skipExportsAnalysis.has(`${cwd}/${file}`),
		exportsIgnored: collector.shouldIgnoreIssue(file, "exports"),
	}));
	const table = entries.filter(({ kinds }) => kinds.includes("entry") || kinds.includes("resolved"));
	return { table: table.sort((a, b) => a.file.localeCompare(b.file)), entries, workspaceDirs: results.includedWorkspaceDirs.map((dir) => relative(cwd, dir) || ".") };
}
