import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerTerminalExtension } from "../../../src/core/extensions/builtin/terminal/extension.ts";
import {
	restoreSessionTestHooks,
	whenRestoreDecided,
} from "../../../src/core/extensions/builtin/terminal/restore-session.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createSessionGeneration, type SessionGeneration } from "../terminal-restore-session-harness.ts";

let root: string;
const active = new Set<SessionGeneration>();

beforeEach(() => {
	initTheme("dark");
	root = mkdtempSync(join(tmpdir(), "restore-retention-"));
});

async function open(sessionId: string) {
	const session = createSessionGeneration({ cwd: root, sessionDir: root, sessionId, mode: "rpc" });
	registerTerminalExtension(session.pi);
	active.add(session);
	await session.emit("session_start", { type: "session_start", reason: "startup" });
	return session;
}

async function close(session: SessionGeneration, reason = "quit") {
	await session.emit("session_shutdown", { type: "session_shutdown", reason });
	active.delete(session);
}

afterEach(async () => {
	for (const session of active) await close(session);
	rmSync(root, { recursive: true, force: true });
});

// #8644: the host and its module graph stay alive across all thirty sessions.
it("returns restore decisions to baseline after 30 distinct RPC sessions close", async () => {
	const baseline = restoreSessionTestHooks.pendingDecisions;
	for (let i = 0; i < 30; i++) await close(await open(`fresh-${i}`));
	expect(restoreSessionTestHooks.pendingDecisions).toBe(baseline);
});

it("a session with nothing to restore releases its decision before shutdown", async () => {
	const baseline = restoreSessionTestHooks.pendingDecisions;
	await open("no-manifest");
	expect(restoreSessionTestHooks.pendingDecisions).toBe(baseline);
});

it("retiring an old generation leaves a newer lease waiter alone and reload releases that waiter", async () => {
	const baseline = restoreSessionTestHooks.pendingDecisions;
	const id = "overlap";
	const old = await open(id);
	const dir = join(root, "extensions", "terminal");
	// A directory in the lease file's place forces the real keeper to wait.
	const lease = join(dir, `${id}.lease`);
	mkdirSync(lease, { recursive: true });
	writeFileSync(join(dir, `${id}.json`), "{}");
	const current = await open(id).finally(() => rmdirSync(lease));
	const pending = whenRestoreDecided(id);
	let settled = false;
	void pending.then(() => {
		settled = true;
	});
	expect(restoreSessionTestHooks.pendingDecisions).toBe(baseline + 1);
	await close(old);
	expect(settled).toBe(false);
	expect(whenRestoreDecided(id)).toBe(pending);
	await close(current, "reload");
	expect(restoreSessionTestHooks.pendingDecisions).toBe(baseline);
	await pending;
	await close(await open(id));
});
