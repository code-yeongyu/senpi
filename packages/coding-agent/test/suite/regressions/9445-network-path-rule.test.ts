import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { type FileFacts, type HostAnswer, MachineOpError } from "@code-yeongyu/senpi-machine-ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallLookups, Lookup } from "../../../src/core/extensions/builtin/moved-path-guard/lookups.ts";
import {
	type HostLookup,
	networkPathProblem,
} from "../../../src/core/extensions/builtin/moved-path-guard/network-paths.ts";
import { answer, createMovedPathProbe } from "../../../src/core/extensions/builtin/moved-path-guard/resolve-async.ts";
import { breadcrumbBody, HOME_ID, MOVED_WORKTREE } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9445, #9463: which Windows network paths the guard refuses, and that it does so only after a move.
const ownAddress = Object.values(networkInterfaces())
	.flatMap((entries) => entries ?? [])
	.find((entry) => !entry.internal && entry.family === "IPv4")?.address;
const own = (name: string): string[][] =>
	ownAddress === undefined ? [] : [["\\\\" + name + "\\share\\x", "this computer"]];

/** Paths that need no lookup, and what is wrong with them. */
const KNOWN: string[][] = [
	[String.raw`\\localhost\share\x`, "this computer"],
	[String.raw`\\LOCALHOST@SSL@8443\share\x`, "this computer"],
	["//localhost/share/x", "this computer"],
	[String.raw`\\127.8.9.1\x\y`, "this computer"],
	[String.raw`\\0--1.ipv6-literal.net\x\y`, "this computer"],
	["\\\\" + hostname() + "\\share", "this computer"],
	...own(ownAddress ?? ""),
	[String.raw`\\localhost\C$\x`, "administrative share"],
	[String.raw`\\other\C$\x`, "administrative share"],
	[String.raw`\\other\ADMIN$`, "administrative share"],
	[String.raw`\\?\UNC\other\share\x`, "device path"],
	[String.raw`\\.\C:\x`, "device path"],
];
/** Paths whose server has to be looked up. */
const LOOKED_UP: string[][] = [
	[String.raw`\\alias.example\share\x`, "alias.example is this computer"],
	...own("pc.example"),
	[String.raw`\\broken\share\x`, "broken failed with EAI_AGAIN"],
	[String.raw`\\silent\share\x`, "silent did not resolve within 5 seconds"],
];

const names: Record<string, HostAnswer> = {
	"alias.example": { addresses: ["::ffff:127.0.0.1"] },
	...(ownAddress === undefined ? {} : { "pc.example": { addresses: [ownAddress] } }),
	other: { addresses: ["203.0.113.7"] },
	broken: { code: "EAI_AGAIN" },
};
const hosts: HostLookup = async (asked) =>
	new Map(asked.filter((host) => host !== "silent").map((host) => [host, names[host] ?? { code: "ENOTFOUND" }]));
const moved = async (): Promise<boolean> => true;
const notMoved = async (): Promise<boolean> => false;

describe("the rule for Windows network paths (#9445)", () => {
	it.each([...KNOWN, ...LOOKED_UP])("refuses %s after a folder moved: %s", async (path = "", why) => {
		expect((await networkPathProblem([path], moved, "win32", hosts))?.why).toContain(why);
	});

	it.each([...KNOWN, ...LOOKED_UP])("lets %s pass and asks for no name while no folder moved", async (path = "") => {
		const asked = vi.fn(hosts);

		await expect(networkPathProblem([path], notMoved, "win32", asked)).resolves.toBeUndefined();
		expect(asked).not.toHaveBeenCalled();
	});

	it.each(KNOWN)("judges a local link that leads to %s the same way: %s", async (path = "", why = "") => {
		const leadsThere = (async () => path) as unknown as Lookup;
		const link = { op: "canonical", path: String.raw`C:\link` } as const;

		await expect(answer(link, "win32", leadsThere, moved)).rejects.toThrow(why);
		await expect(answer(link, "win32", leadsThere, notMoved)).resolves.toBe(path);
	});

	it.each([
		String.raw`\\other\share\x`,
		String.raw`\\unknown\share\x`,
		"//foo/bar",
		"//word",
		String.raw`C:\x`,
		String.raw`\\?\C:\x`,
	])("allows %s after a folder moved", async (path) => {
		await expect(networkPathProblem([path], moved, "win32", hosts)).resolves.toBeUndefined();
	});

	it("asks nothing on other systems, and nothing about names it knows", async () => {
		const asked = vi.fn(hosts);

		await networkPathProblem(["//other/share"], moved, "posix", asked);
		await networkPathProblem([String.raw`\\localhost\share`], moved, "win32", asked);

		expect(asked).not.toHaveBeenCalled();
	});

	it("asks for all names of a call at once, and keeps certain answers for a minute only", async () => {
		vi.useFakeTimers();
		try {
			const asked = vi.fn(hosts);
			const paths = [String.raw`\\one\a\1`, String.raw`\\one\a\2`, String.raw`\\two\a`];
			await networkPathProblem(paths, moved, "win32", asked);
			await networkPathProblem(paths, moved, "win32", asked);
			expect(asked.mock.calls).toEqual([[["one", "two"]]]);

			vi.advanceTimersByTime(60_001);
			await networkPathProblem(paths, moved, "win32", asked);
			expect(asked).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks again for a server that gave no answer the last time", async () => {
		const asked = vi.fn<HostLookup>().mockResolvedValueOnce(new Map()).mockImplementationOnce(hosts);
		const paths = [String.raw`\\late\share`];

		expect((await networkPathProblem(paths, moved, "win32", asked))?.why).toContain("late did not resolve");
		await expect(networkPathProblem(paths, moved, "win32", asked)).resolves.toBeUndefined();
	});

	it("asks whether a folder moved only for a network path, and refuses when that has no answer", async () => {
		const unanswered = vi.fn(async (): Promise<boolean> => {
			throw new MachineOpError("policy_denied", "nobody knows");
		});

		await networkPathProblem([String.raw`C:\x`, String.raw`\\?\C:\x`, "//word"], unanswered, "win32", hosts);
		expect(unanswered).not.toHaveBeenCalled();
		for (const path of [String.raw`\\localhost\share`, String.raw`\\other\C$\x`, "//foo/bar"])
			expect(await networkPathProblem([String.raw`C:\project`, path], unanswered, "win32", hosts)).toEqual({
				path,
				why: "nobody knows",
			});
	});
});

describe("whether this computer has a folder that moved (#9463)", () => {
	const root = join(homedir(), ".t3");
	const newHome = join(homedir(), ".omo", "desktop");
	const breadcrumb = breadcrumbBody(newHome, [MOVED_WORKTREE]);
	const marker = { kind: "omo-desktop-data-home", appId: "com.omo.desktop", schemaVersion: 1, homeId: HOME_ID };
	let files: Map<string, unknown>;
	let mtimeMs = 0;

	beforeEach(() => {
		// The guard keeps a parsed file by its time stamp, so each test's files are newer ones.
		mtimeMs += 1;
		files = new Map<string, unknown>([
			[join(root, "omo-desktop-moved.json"), breadcrumb],
			[join(newHome, "omo-desktop-home.json"), marker],
		]);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	const facts = (file: boolean, mode: number): FileFacts => ({
		...{ file, directory: !file, mode, mtimeMs, size: 1, ino: 1, dev: 1 },
		uid: process.getuid?.() ?? 0,
	});
	/** A disk that holds only `files`. */
	const disk = (async (op: string, path: string) => {
		if (op === "realpath") return path;
		if (op !== "read") return facts(false, 0o700);
		if (!files.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return { facts: facts(true, 0o600), text: JSON.stringify(files.get(path)) };
	}) as unknown as Lookup;
	const probe = (ask: Lookup) => createMovedPathProbe("win32", { ask, close: () => {} } satisfies CallLookups);

	it("says yes for a breadcrumb the guard trusts, and no without one", async () => {
		await expect(probe(disk).hasMovedFolder()).resolves.toBe(true);

		files.delete(join(root, "omo-desktop-moved.json"));
		await expect(probe(disk).hasMovedFolder()).resolves.toBe(false);
	});

	it.each([
		["names a home outside the user's", { ...breadcrumb, movedTo: join(homedir(), "..", "elsewhere") }, marker],
		["belongs to another home", breadcrumb, { ...marker, homeId: "another-home" }],
		["names a home without a marker", breadcrumb, undefined],
		["is not one", { kind: "something-else" }, marker],
	])("says no when the breadcrumb %s", async (_why, body, home) => {
		files.set(join(root, "omo-desktop-moved.json"), body);
		files.set(join(newHome, "omo-desktop-home.json"), home);

		await expect(probe(disk).hasMovedFolder()).resolves.toBe(false);
	});

	it("rejects when the lookup fails", async () => {
		const fails = (async () => {
			throw Object.assign(new Error("EIO"), { code: "EIO" });
		}) as unknown as Lookup;

		await expect(probe(fails).hasMovedFolder()).rejects.toThrow("EIO");
	});

	it("rejects after 2 seconds without an answer", async () => {
		let release = (_error: Error): void => {};
		// Windows looks at the file with lstat before it opens it.
		for (const name of ["lstat", "open"] as const)
			vi.spyOn(fsPromises, name).mockImplementation(
				() =>
					new Promise<never>((_resolve, reject) => {
						release = reject;
					}),
			);
		syncBuiltinESMExports();
		vi.useFakeTimers();

		const hangs = expect(createMovedPathProbe("win32").hasMovedFolder()).rejects.toThrow(
			"did not finish within 2 seconds",
		);
		await vi.advanceTimersByTimeAsync(2100);
		await hangs;
		release(new Error("the mount answered"));
	});

	it("waits for lookups that answer, whatever they take together (senpi#9549)", async () => {
		vi.useFakeTimers();
		const slow = (async (...args: Parameters<Lookup>) => {
			await vi.advanceTimersByTimeAsync(700);
			return disk(...args);
		}) as unknown as Lookup;

		await expect(probe(slow).hasMovedFolder()).resolves.toBe(true);
	});
});
