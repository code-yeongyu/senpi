import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, rename, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lockStoreSync } from "../../../src/core/file-lock.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { buildRpcSessionState } from "../../../src/modes/rpc/rpc-session-state.ts";
import { makeHarness } from "../rpc-connection-harness.ts";

let dir: string;
let project: string;
let file: string;
let store: ProjectTrustStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "trust-snapshot-"));
	project = join(dir, "project");
	file = join(dir, "trust.json");
	store = new ProjectTrustStore(dir);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

// senpi#1393: neither a held writer nor an in-progress publication can break a reader.
it("serves the last published decision under a concurrent writer without disturbing its lock", async () => {
	await store.set(project, true);
	const lockfilePath = `${file}.lock`;
	const release = lockStoreSync(dir, { realpath: false, lockfilePath });
	try {
		const owner = readFileSync(`${lockfilePath}.owner`);
		expect(store.getEntry(join(project, "child"))?.decision).toBe(true);
		expect(store.get(join(dir, "elsewhere"))).toBeNull();
		expect(readFileSync(`${lockfilePath}.owner`)).toEqual(owner);
		expect(existsSync(lockfilePath)).toBe(true);
	} finally {
		release();
	}
	await store.set(project, false);
	expect(store.get(join(project, "child"))).toBe(false);
});

it("a reader that already opened the previous file keeps its complete snapshot across publication", async () => {
	await store.set(project, true);
	const original = readFileSync(file, "utf8");
	const reader = await open(file, "r");
	try {
		await store.set(project, false);
		expect(store.get(project)).toBe(false);
		expect(await reader.readFile("utf8")).toBe(original);
	} finally {
		await reader.close();
	}
});

it("does not reuse a positive decision after the published snapshot becomes invalid", async () => {
	await store.set(project, true);
	expect(store.get(project)).toBe(true);
	writeFileSync(file, "{");
	expect(() => store.get(project)).toThrow(/Failed to read trust store/);
	writeFileSync(file, JSON.stringify({ [project]: "true" }));
	expect(() => store.getEntry(project)).toThrow(/Invalid trust store/);
});

it("projects RPC state while a writer holds the store and reflects a later revocation", async () => {
	const harness = makeHarness(dir);
	try {
		const { session } = harness.runtimeHost;
		vi.spyOn(session, "agentDir", "get").mockReturnValue(dir);
		const cwd = session.sessionManager.getCwd();
		await store.set(cwd, true);
		const release = lockStoreSync(dir, { realpath: false, lockfilePath: `${file}.lock` });
		try {
			expect(buildRpcSessionState(session).projectTrusted).toBe(true);
		} finally {
			release();
		}
		await store.set(cwd, false);
		expect(buildRpcSessionState(session).projectTrusted).toBe(false);
	} finally {
		vi.restoreAllMocks();
		harness.cleanup();
	}
});

it("lets the current holder release on the next turn while another writer waits", async () => {
	const release = lockStoreSync(dir, { realpath: false, lockfilePath: `${file}.lock` });
	const pending = store.set(project, true);
	// Enter the queued writer once while the other process owns the lock.
	await Promise.resolve();
	release();
	await pending;
	expect(store.get(project)).toBe(true);
	expect(existsSync(`${file}.lock`)).toBe(false);
});

it("publishes to the target of a linked trust store and leaves the link in place", async () => {
	const target = join(dir, "saved.json");
	await symlink("saved.json", file, "file");
	await store.set(project, true);
	expect((await lstat(file)).isSymbolicLink()).toBe(true);
	expect(Object.values(JSON.parse(readFileSync(target, "utf8")))).toEqual([true]);
	await store.set(project, false);
	expect((await lstat(file)).isSymbolicLink()).toBe(true);
	expect(Object.values(JSON.parse(readFileSync(target, "utf8")))).toEqual([false]);
	expect(store.get(project)).toBe(false);
});

it("invalidates a revision on an equal-size replacement with the same timestamp", async () => {
	await store.set(project, true);
	const original = readFileSync(file, "utf8");
	const replacement = join(dir, "replacement.json");
	const timestamp = new Date("2026-01-01T00:00:00Z");
	await utimes(file, timestamp, timestamp);
	const revision = await store.revision();
	writeFileSync(replacement, original.replace("true", "null"));
	await utimes(replacement, timestamp, timestamp);
	await rename(replacement, file);
	expect(await store.revision()).not.toBe(revision);
	expect(store.get(project)).toBeNull();
});
