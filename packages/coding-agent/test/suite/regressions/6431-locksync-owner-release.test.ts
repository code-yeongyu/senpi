// senpi#6431: the synchronous proper-lockfile callers (auth storage, settings, the two trust stores) removed their lock
// by path on release. A holder whose process stalled past the stale bound inside its critical section (a suspend) and
// was taken over then deleted the next holder's lock, so a third holder could take it while the second was writing.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileAuthStorageBackend } from "../../../src/core/auth-storage.ts";
import { FileHookStateStorage } from "../../../src/core/extensions/builtin/hooks/trust-storage.ts";
import { lockStoreSync, lockSyncOwnerChecked, withSessionStoreLocks } from "../../../src/core/file-lock.ts";
import { FileSettingsStorage, getSettingsPath } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { unknownSessionRegistry } from "../rpc-host-observer-support.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = fs.mkdtempSync(join(tmpdir(), "senpi-6431-"));
	roots.push(root);
	return root;
}

/** What a stale takeover leaves behind while the first holder is stalled: the next holder's lock and token. */
function takeOver(lockDir: string): void {
	fs.rmSync(`${lockDir}.owner`, { force: true });
	fs.rmdirSync(lockDir);
	fs.mkdirSync(lockDir);
	fs.writeFileSync(`${lockDir}.owner`, "next-holder");
}

function expectNextHolderKept(lockDir: string): void {
	expect(fs.statSync(lockDir).isDirectory()).toBe(true);
	expect(fs.readFileSync(`${lockDir}.owner`, "utf8")).toBe("next-holder");
}

it("auth storage leaves the next holder's lock in place when it was taken over inside withLock", () => {
	const authPath = join(scratch(), "auth.json");
	const storage = new FileAuthStorageBackend(authPath);

	storage.withLock(() => {
		takeOver(`${authPath}.lock`);
		return { result: undefined };
	});

	expectNextHolderKept(`${authPath}.lock`);
});

it("settings storage leaves the next holder's lock in place when it was taken over inside withLock", () => {
	const root = scratch();
	const agentDir = join(root, "agent");
	fs.mkdirSync(agentDir);
	const storage = new FileSettingsStorage(root, agentDir, root);
	const settingsPath = getSettingsPath(root, agentDir, "global", root);
	const lockDir = `${settingsPath}.lock`;
	let calls = 0;

	// The first call runs before the lock; a write landing meanwhile makes withLock re-merge under the lock, which is
	// the critical section the takeover has to hit.
	storage.withLock("global", () => {
		calls += 1;
		if (calls === 1) fs.writeFileSync(settingsPath, '{"theme":"dark"}');
		else takeOver(lockDir);
		return '{"theme":"light"}';
	});

	expect(calls).toBe(2);
	expectNextHolderKept(lockDir);
});

it("a lockfilePath lock (the trust stores' form) leaves the next holder's lock in place after a takeover", () => {
	const dir = scratch();
	const lockPath = join(dir, "trust.json.lock");
	const release = lockSyncOwnerChecked(dir, { realpath: false, lockfilePath: lockPath });

	takeOver(lockPath);
	release();

	expectNextHolderKept(lockPath);
});

it("a holder that kept its lock removes the lock and its own token on release", () => {
	const dir = scratch();
	const lockPath = join(dir, "trust.json.lock");
	const release = lockSyncOwnerChecked(dir, { realpath: false, lockfilePath: lockPath });
	expect(JSON.parse(fs.readFileSync(`${lockPath}.owner`, "utf8"))).toMatchObject({
		token: expect.stringMatching(/^[0-9a-f]{32}$/),
		pid: process.pid,
	});

	release();

	expect(fs.readdirSync(dir)).toEqual([]);
});

// Exercise the real RPC dispatch boundary. The registry answers unknown_session
// after the storage work, so assert its completion outside the router's error handler.
async function duringCommand(work: () => void): Promise<void> {
	let completed = false;
	const router = new SessionCommandRouter(
		unknownSessionRegistry(() => {
			work();
			completed = true;
		}),
		new SessionEventWriter(() => {}),
		{ cwd: process.cwd() },
	);
	try {
		await router.handle({ type: "get_state", sessionId: "store-lock" });
		expect(completed).toBe(true);
	} finally {
		await router.dispose();
	}
}

it("reacquires a session store in one turn without waiting on its own release or writing a sidecar", async () => {
	const path = join(scratch(), "auth.json");
	const storage = new FileAuthStorageBackend(path);
	await duringCommand(() => {
		for (let i = 0; i < 2; i++) {
			storage.withLock(() => {
				expect(fs.existsSync(`${path}.lock`)).toBe(true);
				expect(fs.existsSync(`${path}.lock.owner`)).toBe(false);
				return { result: undefined };
			});
			expect(fs.existsSync(`${path}.lock`)).toBe(false);
		}
	});
});

it("keeps the new holder's lock and token after a session store takeover", async () => {
	const path = join(scratch(), "auth.json");
	const storage = new FileAuthStorageBackend(path);
	await duringCommand(() => {
		storage.withLock(() => {
			takeOver(`${path}.lock`);
			return { result: undefined };
		});
	});
	expectNextHolderKept(`${path}.lock`);
});

it("invalidates the previous token before a session takes over a stale lock", async () => {
	const path = join(scratch(), "auth.json");
	const dir = `${path}.lock`;
	fs.mkdirSync(dir);
	fs.writeFileSync(`${dir}.owner`, "previous");
	fs.utimesSync(dir, 1, 1);
	const storage = new FileAuthStorageBackend(path);
	await duringCommand(() => {
		storage.withLock(() => {
			expect(fs.existsSync(`${dir}.owner`)).toBe(false);
			return { result: undefined };
		});
	});
	expect(fs.existsSync(dir)).toBe(false);
});

// senpi#8591: both stores pass the agent directory to the lock library.
it("allows the next trust read after a project trust read and hook update in the same turn", async () => {
	const agentDir = scratch();
	const trust = new ProjectTrustStore(agentDir);
	const hooks = new FileHookStateStorage({ agentDir, cwd: agentDir });
	await withSessionStoreLocks(async () => {
		trust.get(agentDir);
		hooks.update("global", (current) => current);
	});
	expect(trust.get(agentDir)).toBeNull();
	expect(fs.existsSync(join(agentDir, "trust.json.lock"))).toBe(false);
	expect(fs.existsSync(join(agentDir, "hooks-state.json.lock"))).toBe(false);
});

it("keeps a held project trust lock independent of a nested hook update", async () => {
	const agentDir = scratch();
	const lockfilePath = join(agentDir, "trust.json.lock");
	await withSessionStoreLocks(async () => {
		const release = lockStoreSync(agentDir, { realpath: false, lockfilePath });
		try {
			new FileHookStateStorage({ agentDir, cwd: agentDir }).update("global", (current) => current);
			expect(fs.existsSync(lockfilePath)).toBe(true);
		} finally {
			release();
		}
		expect(fs.existsSync(lockfilePath)).toBe(false);
	});
});

it("releases a trust write that spans successive heartbeats", async () => {
	const agentDir = scratch();
	const trust = new ProjectTrustStore(agentDir);
	const lockDir = join(agentDir, "trust.json.lock");
	// This millisecond can round just below the boundary in Node's utimes.
	vi.useFakeTimers({ now: 1_797_123_456_007 });
	try {
		await withSessionStoreLocks(async () => {
			const writing = trust.set(agentDir, true);
			// Let the queued writer acquire and start reading the generation file.
			await Promise.resolve();
			try {
				for (let i = 0; i < 2; i++) {
					const before = fs.statSync(lockDir).mtimeMs;
					vi.advanceTimersByTime(5_000);
					expect(fs.statSync(lockDir).mtimeMs).toBeGreaterThan(before);
				}
			} finally {
				await writing;
			}
		});
	} finally {
		vi.useRealTimers();
	}
	expect(fs.existsSync(lockDir)).toBe(false);
	expect(trust.get(agentDir)).toBe(true);
});
