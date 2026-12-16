/**
 * A listing reuses the key it last resolved for a session file's spelling instead of walking every open session's
 * path on every `list_sessions`; every sync that decides a reservation (open, switch, claim, replacement) resolves it
 * again. Pins that a reused key never reaches a reservation decision: once a directory in the spelling is re-pointed,
 * a listing changes nothing and the next fresh sync moves the claim to the file the spelling now names.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncRuntimeMetadata } from "../../src/modes/rpc/session-registry-claims.ts";
import type { RpcSessionEntry } from "../../src/modes/rpc/session-registry-types.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sessionEntry(sessionFile: string): RpcSessionEntry {
	const sessionManager = {
		getSessionFile: () => sessionFile,
		getSessionId: () => "019b2c3d-0000-7000-8000-000000000001",
		getCwd: () => "/",
	};
	return {
		state: "open",
		kind: "interactive",
		context: {},
		profile: { cwd: "/" },
		cwd: "/",
		attachments: 1,
		lastCommandAt: 0,
		lifecycleMutex: Promise.resolve(),
		runtime: { session: { sessionManager } },
	} as unknown as RpcSessionEntry;
}

describe("session file key resolution", () => {
	it("keeps a listing out of reservations and re-resolves a re-pointed spelling on the next fresh sync", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-file-key-")));
		roots.push(root);
		for (const target of ["first", "second"]) {
			mkdirSync(join(root, target));
			writeFileSync(join(root, target, "session.jsonl"), "");
		}
		const link = join(root, "workspace");
		symlinkSync(join(root, "first"), link, "dir");
		const entry = sessionEntry(join(link, "session.jsonl"));
		const reservations = new Set<string>();

		syncRuntimeMetadata([entry], reservations, undefined);
		expect(entry.reservationKey).toBe(join(root, "first", "session.jsonl"));

		unlinkSync(link);
		symlinkSync(join(root, "second"), link, "dir");
		syncRuntimeMetadata([entry], reservations, undefined, "known");
		expect(entry.reservationKey).toBe(join(root, "first", "session.jsonl"));
		expect([...reservations]).toEqual([join(root, "first", "session.jsonl")]);

		syncRuntimeMetadata([entry], reservations, undefined);
		expect(entry.reservationKey).toBe(join(root, "second", "session.jsonl"));
		expect([...reservations]).toEqual([join(root, "second", "session.jsonl")]);
	});
});
