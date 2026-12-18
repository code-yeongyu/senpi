import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { MachineOpError } from "../src/errors.ts";
import { createLocalFileOps } from "../src/files/local-files.ts";
import { createSmallest } from "../src/files/smallest.ts";

// sisyphuslabs/omo-relay-daemon#1508: a glob cut to a limit answered whichever matches the walk found first, so the same
// tree, pattern and limit could answer different paths. order "sorted" answers the limit smallest paths of all visible
// matches, the same in any walk order, holding at most limit paths at a time.
const savedPath = process.env.PATH;
const savedState = process.env.OMO_DEVICE_SERVICE_STATE_DIR;
const dirs: string[] = [];
afterEach(async () => {
	process.env.PATH = savedPath;
	if (savedState === undefined) delete process.env.OMO_DEVICE_SERVICE_STATE_DIR;
	else process.env.OMO_DEVICE_SERVICE_STATE_DIR = savedState;
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const names = Array.from({ length: 10_001 }, (_, i) => `${String(i).padStart(5, "0")}.ts`);
const shuffled = (seed: number): string[] => {
	const out = [...names];
	let s = seed;
	for (let i = out.length - 1; i > 0; i -= 1) {
		s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
		const j = s % (i + 1);
		[out[i], out[j]] = [out[j] as string, out[i] as string];
	}
	return out;
};

describe("createSmallest: the limit smallest of a stream, in any order", () => {
	it("10,001 paths forward, reversed and shuffled with limit 2 all answer the two smallest", () => {
		for (const order of [names, [...names].reverse(), shuffled(1), shuffled(2), shuffled(3)]) {
			const pick = createSmallest(2);
			for (const name of order) {
				pick.offer(name);
				assert.ok(pick.held <= 2);
			}
			assert.deepEqual(pick.result(), ["00000.ts", "00001.ts"]);
			assert.equal(pick.seen, 10_001);
		}
	});
	it("limit 0 holds nothing and still counts", () => {
		const pick = createSmallest(0);
		pick.offer("a");
		assert.deepEqual(pick.result(), []);
		assert.equal(pick.seen, 1);
	});
});

const ctxFor = (root: string) =>
	({
		scope: { id: "s", root },
		principal: { kind: "local-session", id: "p" },
		signal: new AbortController().signal,
		limits: { readMaxBytes: 1 << 20, execStdoutMaxBytes: 0, execStderrMaxBytes: 0, execTimeoutDefaultMs: 60_000 },
		policy: {},
	}) as never;

const tree = async (files: number, perDir: number): Promise<string> => {
	const root = await mkdtemp(join(tmpdir(), "glob-sorted-"));
	dirs.push(root);
	for (let i = 0; i < files; i += 1) {
		const dir = join(root, `d${String(Math.floor(i / perDir)).padStart(3, "0")}`);
		if (i % perDir === 0) await mkdir(dir, { recursive: true });
		await writeFile(join(dir, `${String(i).padStart(5, "0")}.ts`), "");
	}
	return root;
};

for (const backend of ["fd", "walk"] as const) {
	describe(`order "sorted" on the ${backend} backend`, () => {
		const prepare = async () => {
			if (backend === "walk") {
				process.env.PATH = await mkdtemp(join(tmpdir(), "glob-no-fd-"));
				dirs.push(process.env.PATH);
			}
		};
		it("a 2,001-file tree over 41 directories answers the same two smallest paths on every run", async () => {
			await prepare();
			const root = await tree(2_001, 49);
			const files = createLocalFileOps({});
			const answers: string[][] = [];
			for (let run = 0; run < 3; run += 1) {
				const r = await files.glob(
					{ pattern: "*.ts", cwd: root, limit: 2, order: "sorted" } as never,
					ctxFor(root),
				);
				answers.push(r.entries.map((e) => e.path));
				assert.equal(r.truncated, true);
			}
			const want = [join(root, "d000", "00000.ts"), join(root, "d000", "00001.ts")].map((p) =>
				p.slice(root.length + 1),
			);
			for (const a of answers)
				assert.deepEqual(
					a.map((p) => (p.startsWith(root) ? p.slice(root.length + 1) : p)),
					want,
				);
		});
		it("limit 0 answers no entries, truncated only when a match exists", async () => {
			await prepare();
			const root = await tree(3, 10);
			const files = createLocalFileOps({});
			const some = await files.glob(
				{ pattern: "*.ts", cwd: root, limit: 0, order: "sorted" } as never,
				ctxFor(root),
			);
			assert.deepEqual([some.entries, some.truncated], [[], true]);
			const none = await files.glob(
				{ pattern: "*.md", cwd: root, limit: 0, order: "sorted" } as never,
				ctxFor(root),
			);
			assert.deepEqual([none.entries, none.truncated], [[], false]);
		});
		it("matches that fit in the limit answer all of them, sorted, not truncated", async () => {
			await prepare();
			const root = await tree(5, 2);
			const files = createLocalFileOps({});
			const r = await files.glob({ pattern: "*.ts", cwd: root, limit: 10, order: "sorted" }, ctxFor(root));
			const rel = r.entries.map((e) => (e.path.startsWith(root) ? e.path.slice(root.length + 1) : e.path));
			assert.deepEqual(rel, [...rel].sort());
			assert.equal(rel.length, 5);
			assert.equal(r.truncated, false);
		});
		it("a hidden match that sorts first never takes a place: limit 2 answers the two smallest visible paths", async () => {
			await prepare();
			const root = await tree(4, 10);
			const identity = await mkdtemp(join(tmpdir(), "glob-identity-"));
			dirs.push(identity);
			await writeFile(join(identity, "secret.ts"), "");
			process.env.OMO_DEVICE_SERVICE_STATE_DIR = identity;
			// Sorts before every visible match, and fd's --exclude does not catch it: only the canonical-path gate does.
			await symlink(join(identity, "secret.ts"), join(root, "0-first.ts"));
			const files = createLocalFileOps({});
			const r = await files.glob({ pattern: "*.ts", cwd: root, limit: 2, order: "sorted" }, ctxFor(root));
			const rel = r.entries.map((e) => (e.path.startsWith(root) ? e.path.slice(root.length + 1) : e.path));
			assert.deepEqual(rel, [join("d000", "00000.ts"), join("d000", "00001.ts")]);
			assert.equal(r.truncated, true);
		});
		it("limit 0 with only hidden matches answers no entries and is not truncated", async () => {
			await prepare();
			const root = await mkdtemp(join(tmpdir(), "glob-only-hidden-"));
			dirs.push(root);
			const identity = await mkdtemp(join(tmpdir(), "glob-identity-"));
			dirs.push(identity);
			await writeFile(join(identity, "secret.ts"), "");
			process.env.OMO_DEVICE_SERVICE_STATE_DIR = identity;
			await symlink(join(identity, "secret.ts"), join(root, "0-first.ts"));
			const files = createLocalFileOps({});
			const r = await files.glob({ pattern: "*.ts", cwd: root, limit: 0, order: "sorted" }, ctxFor(root));
			assert.deepEqual([r.entries, r.truncated], [[], false]);
		});
	});
}

describe("a glob whose fd cannot be started", () => {
	it("rejects io_error at once: no hang and no unhandled rejection", async () => {
		const root = await mkdtemp(join(tmpdir(), "glob-no-spawn-"));
		dirs.push(root);
		await writeFile(join(root, "a.ts"), "");
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => void unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const files = createLocalFileOps({ resolveFd: async () => join(root, "no-such-fd") });
			const outcome = await Promise.race([
				files.glob({ pattern: "*.ts", cwd: root, limit: 2, order: "sorted" }, ctxFor(root)).then(
					() => "answered",
					(error: unknown) => error,
				),
				new Promise((resolve) => setTimeout(() => resolve("hung"), 5_000)),
			]);
			assert.ok(outcome instanceof MachineOpError, String(outcome));
			assert.equal(outcome.code, "io_error");
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(unhandled, []);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
