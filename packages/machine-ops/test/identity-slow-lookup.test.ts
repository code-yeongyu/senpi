import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIdentityAccess } from "../src/files/identity-access.ts";

const { lstat, realpath } = fsPromises;
let home: string;
let target: string;
let slow: string;
let asked: () => void;
let answered: () => void;

beforeEach(() => {
	home = mkdtempSync(join(realpathSync(tmpdir()), "identity-slow-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", undefined);
	target = join(home, "new.txt");
	slow = join(home, ".config/typevault/identity.json");
	const answer = Promise.withResolvers<void>();
	answered = answer.resolve;
	let held = false;
	vi.spyOn(fsPromises, "realpath").mockImplementation((async (path: string) => {
		if (path === slow) {
			held = true;
			asked();
			await answer.promise;
			held = false;
		}
		return realpath(path);
	}) as typeof realpath);
	// The open(2)-free walk that follows a timed-out realpath waits for the same filesystem pool.
	vi.spyOn(fsPromises, "lstat").mockImplementation((async (path: string) => {
		if (held) await answer.promise;
		return lstat(path);
	}) as typeof lstat);
	syncBuiltinESMExports();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
	answered();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(home, { recursive: true, force: true });
});

/** Checks the new file and lets `ms` pass once the protected lookup is in flight. */
async function checkFor(ms: number): Promise<{ outcome: Promise<string> }> {
	const inFlight = Promise.withResolvers<void>();
	asked = inFlight.resolve;
	const outcome = checkIdentityAccess(target).then(
		() => "allowed",
		(error: Error) => error.message,
	);
	await inFlight.promise;
	await vi.advanceTimersByTimeAsync(ms);
	return { outcome };
}

describe("a new file while the lookup of a protected identity path is slow (#9596)", () => {
	it("is allowed when the answer comes after five seconds", async () => {
		const { outcome } = await checkFor(5_000);
		answered();
		expect(await outcome).toBe("allowed");
	});

	it("is still refused when the late answer is that file", async () => {
		mkdirSync(join(home, ".config/typevault"), { recursive: true });
		symlinkSync(target, slow);
		const { outcome } = await checkFor(5_000);
		answered();
		expect(await outcome).toBe(`IDENTITY_FILE_REFUSED ${slow}`);
	});

	it("is refused by its own name when no answer comes", async () => {
		const { outcome } = await checkFor(20_000);
		expect(await outcome).toBe(
			`${target} was refused: ${slow} is protected and did not resolve before its deadline, so whether they are the same file is unknown. Nothing was opened; the same call can be sent again.`,
		);
	});
});
