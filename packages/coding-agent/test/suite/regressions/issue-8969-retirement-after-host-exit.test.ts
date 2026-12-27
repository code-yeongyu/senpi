import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { lockOwnerRecord } from "../../../src/core/lock-owner.ts";
import { admitRetirement, readSessionRetirement, recordRetirement } from "../../../src/core/session-retirement.ts";

const target = { durableSessionId: "restarted" };
const id = target.durableSessionId;
const unavailable = {
	code: "retirement_store_unavailable",
	detail: { store: "retired-sessions", action: "check_retirement_store_and_retry" },
};

function fixture() {
	const dir = makeTempDir(join(tmpdir(), "retirement-restart-"));
	const store = join(dir, "retired-sessions");
	return { dir, store, lock: join(store, `${id}.json.lock`) };
}

async function acquire(dir: string, explicit = false) {
	const held = await admitRetirement(dir, target, explicit);
	if (!held) throw new Error("Expected durable admission");
	return held;
}

async function killDuringAdmission(dir: string, explicit: boolean) {
	const source = new URL("../../../src/core/session-retirement.ts", import.meta.url);
	const script = `
		const { admitRetirement } = await import(${JSON.stringify(source.href)});
		const held = await admitRetirement(${JSON.stringify(dir)}, ${JSON.stringify(target)}, ${explicit});
		if (!held) throw new Error("Expected durable admission");
		process.stdin.resume();
		process.stdout.write("held\\n");
	`;
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	const exit = once(child, "exit");
	const lines = createInterface({ input: child.stdout });
	try {
		expect((await lines[Symbol.asyncIterator]().next()).value).toBe("held");
	} finally {
		lines.close();
		child.kill("SIGKILL");
		await exit;
	}
}

describe("retirement admission across host restarts (senpi#8969)", () => {
	it("readmits immediately after a killed opener and leaves no lock behind", async () => {
		const { dir, store } = fixture();
		await killDuringAdmission(dir, false);
		const held = await acquire(dir);
		try {
			await held.check(id);
			await held.consume();
		} finally {
			await held.release();
		}
		expect(await readdir(store)).toEqual([]);
	});

	it("preserves a requested retirement across a killed explicit open and a subsequent rollback", async () => {
		const { dir } = fixture();
		const marker = await recordRetirement(dir, id, "requested");
		await killDuringAdmission(dir, true);
		await expect(admitRetirement(dir, target)).rejects.toMatchObject({ code: "session_retired", detail: marker });
		const reopening = await acquire(dir, true);
		try {
			await reopening.consume();
			expect(await readSessionRetirement(dir, id)).toBeUndefined();
		} finally {
			await reopening.rollback();
		}
		expect(await readSessionRetirement(dir, id)).toEqual(marker);
		expect(await recordRetirement(dir, id, "takeover")).toEqual(marker);
	});

	it("leaves even an old live lock alone and lets retirement proceed after release", async () => {
		const { dir, lock } = fixture();
		const held = await acquire(dir);
		try {
			const old = new Date(Date.now() - 60_000);
			await utimes(lock, old, old);
			await expect(recordRetirement(dir, id, "takeover")).rejects.toMatchObject(unavailable);
			await held.check(id);
			expect(await readSessionRetirement(dir, id)).toBeUndefined();
		} finally {
			await held.release();
		}
		expect(await recordRetirement(dir, id, "takeover")).toMatchObject({ reason: "takeover" });
	});

	it("recovers a legacy directory only when its owner is gone", async () => {
		const { dir, store, lock } = fixture();
		await mkdir(lock, { recursive: true });
		await writeFile(`${lock}.owner`, lockOwnerRecord());
		await expect(admitRetirement(dir, target)).rejects.toMatchObject(unavailable);
		await writeFile(`${lock}.owner`, JSON.stringify({ pid: process.pid, processStartedAtMs: 1, token: "older" }));
		const held = await acquire(dir);
		await held.release();
		expect(await readdir(store)).toEqual([]);
	});

	it("keeps an ownerless directory from this boot when it cannot prove the owner exited", async () => {
		const { dir, store, lock } = fixture();
		await mkdir(lock, { recursive: true });
		await expect(admitRetirement(dir, target)).rejects.toMatchObject(unavailable);
		expect(await readdir(store)).toEqual([`${id}.json.lock`]);
	});

	it("serializes two contenders for a dead owner's admission", async () => {
		const { dir, store, lock } = fixture();
		await mkdir(store);
		await writeFile(lock, JSON.stringify({ pid: process.pid, processStartedAtMs: 1, token: "older" }));
		const decisions = await Promise.all([
			recordRetirement(dir, id, "takeover"),
			recordRetirement(dir, id, "requested"),
		]);
		expect(decisions[0]).toEqual(decisions[1]);
		expect(await readSessionRetirement(dir, id)).toEqual(decisions[0]);
		expect(await readdir(store)).toEqual([`${id}.json`]);
	});

	it("refuses to commit or release another opener's admission after losing ownership", async () => {
		const { dir, lock } = fixture();
		const marker = await recordRetirement(dir, id, "requested");
		const held = await acquire(dir, true);
		const replacement = lockOwnerRecord();
		await rename(lock, `${lock}.previous`);
		await writeFile(lock, replacement);
		try {
			await expect(held.check(id)).rejects.toMatchObject(unavailable);
			await expect(held.consume()).rejects.toMatchObject(unavailable);
			await held.rollback();
		} finally {
			await held.release();
		}
		expect(await readSessionRetirement(dir, id)).toEqual(marker);
		expect(await readFile(lock, "utf8")).toBe(replacement);
	});
});
