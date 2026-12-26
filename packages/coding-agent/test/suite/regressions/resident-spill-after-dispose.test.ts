import { existsSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { ResidentStringStore } from "../../../src/core/session-resident-store.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// An idle release spills tokenized strings to the session's blob directory without being awaited
// (releaseSettledSessionMemory). Its writes went on after dispose() removed that directory, so the
// directory came back with blobs in it while its owner was already deleting the session tree
// (1043-cursor-toolresult-truncate failed its temp cleanup with resident-blobs/<id>/<hash>.blob left).
const KB = 1024;

function spillingSession() {
	const dir = realpathSync(makeTempDir(join(tmpdir(), "resident-spill-dispose-")));
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const store = manager.getResidentStore();
	const blobs = store.resolvedBlobsDir();
	if (!blobs) throw new Error("expected a blob-backed resident store");
	const tokenIds = new Set<string>();
	for (let i = 0; i < 64; i++) store.externalizeCopy({ text: `${i}`.padEnd(8 * KB, "x") }, 4 * KB, tokenIds);
	return { manager, store, blobs, tokenIds };
}

const blobFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".blob")) : []);

describe("a resident spill in flight when its session is disposed", () => {
	it("leaves no blob directory behind once the manager's blobs are released", async () => {
		const { manager, store, blobs, tokenIds } = spillingSession();
		const spill = store.spillResidentAsync(tokenIds);
		manager.dispose();
		await spill;
		await manager.whenBlobsReleased();
		expect(existsSync(blobs)).toBe(false);
	});

	it("stops writing blobs once its store is told to stop", async () => {
		const dir = makeTempDir(join(tmpdir(), "resident-spill-stop-"));
		const blobs = join(dir, "blobs");
		const store = new ResidentStringStore({ maxBytes: 1024 * KB, blobsDir: () => blobs });
		const tokenIds = new Set<string>();
		for (let i = 0; i < 64; i++) store.externalizeCopy({ text: `${i}`.padEnd(8 * KB, "y") }, 4 * KB, tokenIds);
		const spill = store.spillResidentAsync(tokenIds);
		store.stopSpills();
		await spill;
		await store.whenSpillsSettled();
		expect(blobFiles(blobs)).toEqual([]);
		expect(store.size().entries).toBe(64);
	});
});
