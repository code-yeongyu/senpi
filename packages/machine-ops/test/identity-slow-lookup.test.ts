import { vi } from "vitest";

const lookup = vi.hoisted(() => ({
	slow: "",
	asked: undefined as (() => void) | undefined,
	answer: Promise.resolve(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	let held = false;
	return {
		...actual,
		// The open(2)-free walk that follows a timed-out realpath waits for the same filesystem pool.
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			if (held) await lookup.answer;
			return actual.lstat(...args);
		},
		realpath: async (...args: Parameters<typeof actual.realpath>) => {
			if (args[0] === lookup.slow) {
				held = true;
				lookup.asked?.();
				await lookup.answer;
				held = false;
			}
			return actual.realpath(...args);
		},
	};
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkIdentityAccess } from "../src/files/identity-access.ts";

let home: string;
let target: string;
let answered: () => void;

beforeEach(() => {
	home = mkdtempSync(join(realpathSync(tmpdir()), "identity-slow-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", undefined);
	target = join(home, "new.txt");
	lookup.slow = join(home, ".config/typevault/identity.json");
	const answer = Promise.withResolvers<void>();
	lookup.answer = answer.promise;
	answered = answer.resolve;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
	answered();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

/** Checks the new file and lets `ms` pass once the protected lookup is in flight. */
async function checkFor(ms: number): Promise<{ outcome: Promise<string> }> {
	const asked = Promise.withResolvers<void>();
	lookup.asked = asked.resolve;
	const outcome = checkIdentityAccess(target).then(
		() => "allowed",
		(error: Error) => error.message,
	);
	await asked.promise;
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
		symlinkSync(target, lookup.slow);
		const { outcome } = await checkFor(5_000);
		answered();
		expect(await outcome).toBe(`IDENTITY_FILE_REFUSED ${lookup.slow}`);
	});

	it("is refused by its own name when no answer comes", async () => {
		const { outcome } = await checkFor(20_000);
		expect(await outcome).toBe(
			`${target} was refused: ${lookup.slow} is protected and did not resolve before its deadline, so whether they are the same file is unknown. Nothing was opened; the same call can be sent again.`,
		);
	});
});
