import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionToolContext } from "@code-yeongyu/senpi";
import { createDiskCwdVerdictCache } from "../src/written-files/cwd-verdict-cache.ts";
import {
	createGitRunner,
	createNodeFsAccess,
	type RunGit,
	type ScheduleTimeout,
} from "../src/written-files/scan-boundaries.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";
import { workspaceFs } from "../src/written-files/workspace-fs.ts";
import { WrittenFiles } from "../src/written-files/written-files.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";

type ReportToolResult = ExtensionToolContext["reportToolResult"];
export type ReportedResult = Parameters<ReportToolResult>[0];

const roots: string[] = [];
const closers: Array<{ close(): void }> = [];

export function tempRoot(prefix = "senpi-written-files-index-"): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	roots.push(root);
	return root;
}

export function cleanupFixtures(): void {
	for (const subject of closers.splice(0)) subject.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

function track<T extends { close(): void }>(subject: T): T {
	closers.push(subject);
	return subject;
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], {
		cwd,
		encoding: "utf8",
	});
}

export function put(root: string, path: string, content: string | Uint8Array): void {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

export function initRepo(root: string, files: Record<string, string>): string {
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "--quiet", "--initial-branch=main");
	for (const [path, content] of Object.entries(files)) put(repo, path, content);
	git(repo, "add", "--all");
	git(repo, "commit", "--quiet", "--message", "init");
	return repo;
}

export function indexSnapshot(path: string): { readonly hash: string; readonly mtimeNs: bigint } {
	return {
		hash: createHash("sha256").update(readFileSync(path)).digest("hex"),
		mtimeNs: statSync(path, { bigint: true }).mtimeNs,
	};
}

export interface FixtureOptions {
	readonly exclude?: readonly string[];
	readonly timeoutMs?: number;
	readonly pathLimit?: number;
	readonly now?: () => number;
	readonly scheduleTimeout?: ScheduleTimeout;
	readonly env?: () => Readonly<Record<string, string | undefined>>;
	readonly git?: RunGit;
	readonly cwdCachePath?: string;
}

export function scannerFor(cwd: string, artifactsDir: string, options: FixtureOptions = {}): WorkspaceScanner {
	const fs = workspaceFs(
		{ cwd, artifactsDir, ...(options.exclude === undefined ? {} : { exclude: options.exclude }) },
		createNodeFsAccess(),
	);
	return track(
		new WorkspaceScanner({
			cwd,
			artifactsDir,
			git: options.git ?? createGitRunner(options.env ?? (() => process.env)),
			fs,
			timeoutMs: options.timeoutMs ?? 60_000,
			...(options.exclude === undefined ? {} : { exclude: options.exclude }),
			...(options.pathLimit === undefined ? {} : { pathLimit: options.pathLimit }),
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.scheduleTimeout === undefined ? {} : { scheduleTimeout: options.scheduleTimeout }),
			...(options.cwdCachePath === undefined ? {} : { cwdCache: createDiskCwdVerdictCache(options.cwdCachePath) }),
		}),
	);
}

export interface CellFixture {
	readonly writtenFiles: WrittenFiles;
	readonly ctx: ExtensionToolContext;
	readonly reported: ReportedResult[];
}

export function cellFixture(cwd: string, artifactsDir: string, options: FixtureOptions = {}): CellFixture {
	const reported: ReportedResult[] = [];
	const writtenFiles = track(
		new WrittenFiles({
			cwd,
			artifactsDir,
			git: options.git ?? createGitRunner(options.env ?? (() => process.env)),
			fs: createNodeFsAccess(),
			timeoutMs: options.timeoutMs ?? 60_000,
			...(options.exclude === undefined ? {} : { exclude: options.exclude }),
			...(options.pathLimit === undefined ? {} : { pathLimit: options.pathLimit }),
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.scheduleTimeout === undefined ? {} : { scheduleTimeout: options.scheduleTimeout }),
			...(options.cwdCachePath === undefined ? {} : { cwdCachePath: options.cwdCachePath }),
		}),
	);
	const ctx: ExtensionToolContext = {
		...fakeExtensionContext(),
		cwd,
		reportToolResult: async (report) => {
			reported.push(report);
			return { toolCallId: `cell/reported-${reported.length}`, result: undefined, failures: [] };
		},
	};
	return { writtenFiles, ctx, reported };
}

export function reportedPaths(fixture: CellFixture): unknown[] {
	return fixture.reported.map((report) => report.input.path);
}

export async function runCell(fixture: CellFixture, work: () => void): Promise<readonly string[] | undefined> {
	const cell = fixture.writtenFiles.open(fixture.ctx);
	await cell.ready;
	work();
	const outcome = await cell.settle(new AbortController().signal);
	cell.close();
	return outcome?.kind === "written" ? outcome.report.files : undefined;
}
