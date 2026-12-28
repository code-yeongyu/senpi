// The written-files boundaries: a cell closed before its baseline scan starts runs no scan, an over-budget selection
// drops the baseline, the artifacts directory inside the workspace is left out, and a cached plain mode calls no git.
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import type { CwdVerdictCache } from "../src/written-files/cwd-verdict-cache.ts";
import type { FileSignature, GitOutcome } from "../src/written-files/scan-boundaries.ts";
import { WrittenFilesTracker } from "../src/written-files/tracker.ts";
import type { ChangedFile } from "../src/written-files/window.ts";
import type { ScanFs } from "../src/written-files/workspace-fs.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";

const trackerCwd = join("/", "work");

const everyFile = async (changed: readonly ChangedFile[]) => ({
	listed: changed,
	total: changed.length,
	hooks: true,
});

function trackerWorkspace() {
	const dirty = new Map<string, FileSignature>();
	let stamp = 0;
	let scans = 0;
	const tracker = new WrittenFilesTracker({
		cwd: trackerCwd,
		scan: async () => {
			scans += 1;
			return { kind: "files", files: new Map(dirty), head: undefined, tracked: new Set() };
		},
		stat: async (path) => dirty.get(relative(trackerCwd, path).split(sep).join("/")),
		realpath: async (path) => path,
	});
	return {
		tracker,
		scans: () => scans,
		write(path: string): void {
			stamp += 1;
			dirty.set(path, { size: stamp, mtimeMs: stamp, ctimeMs: stamp, ino: 1, dev: 1 });
		},
	};
}

describe("the written-files tracker baseline", () => {
	it("runs no scan for a cell closed before its baseline scan starts", async () => {
		const { tracker, scans } = trackerWorkspace();
		const cell = tracker.open();

		cell.close();
		await Promise.resolve();
		await Promise.resolve();

		expect(scans()).toBe(0);
	});

	it("stays unchecked after an over-budget selection dropped the baseline", async () => {
		const { tracker, write } = trackerWorkspace();
		const cell = tracker.open();
		await cell.ready;
		write("src/a.ts");

		const first = await cell.settle(async () => ({ kind: "over_budget" }) as const);
		const second = await cell.settle(everyFile);

		expect(first).toEqual({ kind: "unchecked", reason: "over_budget", disabled: false });
		expect(second).toEqual({ kind: "unchecked", reason: "over_budget", disabled: false });
	});
});

describe("the workspace scanner", () => {
	const cwd = join("/", "repo", "pkg");
	const signature: FileSignature = { size: 10, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
	const records = (...lines: string[]): GitOutcome => ({ kind: "ok", stdout: `${lines.join("\0")}\0` });

	function scanner(options: {
		readonly artifactsDir?: string;
		readonly answers: Record<string, GitOutcome>;
		readonly cwdCache?: CwdVerdictCache;
	}) {
		const calls: string[][] = [];
		const fs: ScanFs = {
			stat: async () => signature,
			read: async () => undefined,
		};
		const subject = new WorkspaceScanner({
			cwd,
			artifactsDir: options.artifactsDir ?? join("/", "artifacts"),
			fs,
			pathLimit: 10,
			git: async (args) => {
				calls.push([...args]);
				const subcommand = args.find((arg) => !arg.startsWith("--")) ?? "";
				return options.answers[subcommand] ?? { kind: "exit", code: 128 };
			},
			...(options.cwdCache === undefined ? {} : { cwdCache: options.cwdCache }),
		});
		return { subject, calls };
	}

	it("leaves out files under the artifacts directory inside the workspace", async () => {
		const { subject } = scanner({
			artifactsDir: join(cwd, ".senpi", "artifacts"),
			answers: {
				"rev-parse": { kind: "exit", code: 128 },
				init: { kind: "ok", stdout: "" },
				"ls-files": records(".senpi/artifacts/out.ts", "src/a.ts"),
			},
		});

		const scan = await subject.scan();

		expect(scan.kind === "files" ? [...scan.files.keys()] : scan.reason).toEqual(["src/a.ts"]);
	});

	it("runs no git mode detection when the cache says the workspace is plain", async () => {
		const { subject, calls } = scanner({
			answers: {
				init: { kind: "ok", stdout: "" },
				"ls-files": records("src/a.ts"),
			},
			cwdCache: {
				get: () => ({ kind: "plain", gitRoot: null }),
				set: () => {},
			},
		});

		const scan = await subject.scan();

		expect(calls.some((args) => args.includes("rev-parse"))).toBe(false);
		expect(scan.kind === "files" ? [...scan.files.keys()] : scan.reason).toEqual(["src/a.ts"]);
	});
});
