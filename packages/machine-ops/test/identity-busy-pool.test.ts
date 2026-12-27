import { pbkdf2, pbkdf2Sync } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkIdentityAccess } from "../src/files/identity-access.ts";

const JOBS = 48;
/** How long the jobs keep a pool of four threads busy: well past the four seconds a lookup has in this process. */
const QUEUE_MS = 15_000;
let home: string;

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

// The jobs outlive the test: the rest of the queue ends with the test process, which this file has for itself.
it("allows new files while slow jobs fill the thread pool of the process (#9596)", async () => {
	home = mkdtempSync(join(realpathSync(tmpdir()), "identity-busy-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", undefined);
	// The first check of a process also reads the mount table, which a running session has done long ago.
	await checkIdentityAccess(join(home, "first.txt"));
	const startedAt = performance.now();
	pbkdf2Sync("p", "s", 100_000, 64, "sha512");
	const iterations = Math.ceil((100_000 * ((QUEUE_MS * 4) / JOBS)) / (performance.now() - startedAt));
	let ended = 0;
	for (let job = 0; job < JOBS; job += 1) pbkdf2("p", "s", iterations, 64, "sha512", () => (ended += 1));

	const checks = Array.from({ length: 7 }, (_, index) => checkIdentityAccess(join(home, `new-${index}.txt`)));

	await expect(Promise.all(checks)).resolves.toHaveLength(7);
	expect(ended).toBeLessThan(JOBS / 2);
});
