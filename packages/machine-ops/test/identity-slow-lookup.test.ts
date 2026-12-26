import childProcess, { type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIdentityAccess } from "../src/files/identity-access.ts";

interface StartedHelper {
	readonly child: ChildProcess;
	readonly ended: Promise<void>;
}

const { lstat, realpath } = fsPromises;
const { spawn } = childProcess;
let home: string;
let target: string;
let slow: string;
let answered: () => void;
let slowAsked: PromiseWithResolvers<void>;
/** Stands in for the helper: a program, or null for one that cannot start. Undefined runs the real one. */
let helperProgram: string | null | undefined;
let helpers: StartedHelper[];

// In this process the lookup of one protected path hangs until `answered`; the helper process sees the real disk.
beforeEach(() => {
	home = mkdtempSync(join(realpathSync(tmpdir()), "identity-slow-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", undefined);
	target = join(home, "new.txt");
	slow = join(home, ".config/typevault/identity.json");
	const answer = Promise.withResolvers<void>();
	answered = answer.resolve;
	slowAsked = Promise.withResolvers<void>();
	let held = false;
	vi.spyOn(fsPromises, "realpath").mockImplementation((async (path: string) => {
		if (path === slow) {
			held = true;
			slowAsked.resolve();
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
	helperProgram = undefined;
	helpers = [];
	vi.spyOn(childProcess, "spawn").mockImplementation(((command: string, args: string[], options: object) => {
		const program = helperProgram === null ? join(home, "missing") : command;
		const child = spawn(program, helperProgram ? ["-e", helperProgram] : args, options);
		const ended = Promise.withResolvers<void>();
		child.once("exit", () => ended.resolve());
		child.once("error", () => ended.resolve());
		helpers.push({ child, ended: ended.promise });
		return child;
	}) as typeof spawn);
	syncBuiltinESMExports();
});
afterEach(async () => {
	answered();
	// The realm shares one helper, which stays a moment after its last user: the next test has to start its own.
	if (vi.isFakeTimers()) await vi.runAllTimersAsync();
	vi.useRealTimers();
	await Promise.all(helpers.map(({ ended }) => ended));
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(home, { recursive: true, force: true });
});

const check = (): Promise<string> =>
	checkIdentityAccess(target).then(
		() => "allowed",
		(error: Error) => error.message,
	);

/** Lets the patience with this process pass once it looks the protected path up, and returns the helper asked then. */
async function askedHelper(): Promise<StartedHelper> {
	await slowAsked.promise;
	await vi.advanceTimersByTimeAsync(250);
	const [helper] = helpers;
	if (!helper) throw new Error("no helper was asked");
	return helper;
}

describe("a new file while the lookup of a protected identity path is slow (#9596)", () => {
	it("is allowed by the answer of the helper process", async () => {
		expect(await check()).toBe("allowed");
		expect(helpers).toHaveLength(1);
	});

	it("is still refused when the helper finds that the protected path leads to it", async () => {
		mkdirSync(join(home, ".config/typevault"), { recursive: true });
		symlinkSync(target, slow);
		expect(await check()).toBe(`IDENTITY_FILE_REFUSED ${slow}`);
	});

	it("is allowed by a late answer of this process when no helper can start", async () => {
		helperProgram = null;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const outcome = check();
		await (
			await askedHelper()
		).ended;
		await vi.advanceTimersByTimeAsync(1_000);
		answered();
		expect(await outcome).toBe("allowed");
	});

	it("is refused by its own name when neither this process nor the helper gets an answer", async () => {
		// Names the folder it looks at, as the real program does, and then hangs like a lookup on a silent mount.
		helperProgram =
			'process.stdin.once("data", () => { console.log(JSON.stringify({ at: "/silent" })); setInterval(() => {}, 1000); })';
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const outcome = check();
		const { child, ended } = await askedHelper();
		if (!child.stdout) throw new Error("the helper has no output");
		await once(child.stdout, "data");
		const startedAt = performance.now();
		let message: string | undefined;
		void outcome.then((text) => {
			message = text;
		});
		// Only as far as the next timer: between two of them the helper really ends and the mount table is really read.
		while (message === undefined) {
			if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
			await new Promise((resolve) => setImmediate(resolve));
		}
		await ended;
		// As before the helper: the two deadlines of two seconds that this process has.
		expect(performance.now() - startedAt).toBeLessThan(4_500);
		expect(message).toBe(
			`${target} was refused: the lookup of the protected ${slow} was not answered in time, so whether they are the same file is unknown. Nothing was opened; the same call can be sent again.`,
		);
	});
});
