import { mkdirSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import movedPathGuardExtension from "../../../src/core/extensions/builtin/moved-path-guard/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createMovedLayout, type MovedLayout } from "../moved-path-guard-fixtures.ts";

// senpi#9549: the guard gave all paths of a call two seconds together, so a disk that answers slowly refused ordinary
// commands. Every path spelled with SLOW takes 200 ms of the fake clock to look up here, one with HANG never answers and
// one with EBADF fails. Time passes in slow lookups only, so the machine's speed decides nothing.

const SLOW_MS = 200;
const clock = { passed: 0, lookups: 0, release: [] as Array<(error: Error) => void> };

/** Slows the file calls themselves, for the guard's own imports of `node:fs/promises` too. */
function slowFileCalls(): void {
	const real = fsPromises.realpath;
	vi.spyOn(fsPromises, "realpath").mockImplementation((async (path: string) => {
		clock.lookups++;
		if (path.startsWith("/dev/")) throw Object.assign(new Error("EBADF"), { code: "EBADF" });
		if (path.includes("SLOW")) {
			clock.passed += SLOW_MS;
			await vi.advanceTimersByTimeAsync(SLOW_MS);
		}
		if (path.includes("STUCK")) return new Promise<string>((_resolve, reject) => clock.release.push(reject));
		if (path.includes("HANG")) {
			const hangs = new Promise<string>((_resolve, reject) => clock.release.push(reject));
			void vi.advanceTimersByTimeAsync(3000);
			return hangs;
		}
		return real(path);
	}) as typeof fsPromises.realpath);
	syncBuiltinESMExports();
}

type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;

describe.skipIf(process.platform === "win32")("moved-path-guard with slow lookups (#9549, #9556)", () => {
	let layout: MovedLayout;
	let handler: Handler;
	let project: string;

	beforeEach(() => {
		layout = createMovedLayout();
		vi.stubEnv("HOME", layout.home);
		project = join(layout.home, "code");
		mkdirSync(project);
		clock.passed = 0;
		clock.lookups = 0;
		movedPathGuardExtension({
			registerFilesystemPolicy() {},
			on(_event: string, registered: Handler) {
				handler = registered;
			},
		} as unknown as ExtensionAPI);
		slowFileCalls();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	});

	afterEach(() => {
		for (const release of clock.release.splice(0)) release(new Error("the mount answered"));
		vi.useRealTimers();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		layout.cleanup();
	});

	const call = (command: string, signal?: AbortSignal) =>
		handler({ toolName: "bash", input: { command } }, { cwd: project, signal });
	const slow = (count: number) => Array.from({ length: count }, (_, index) => join(project, `SLOW${index}`)).join(" ");

	it("runs a command whose lookups are slow but all answer, whatever they take together", async () => {
		expect(await call(`touch ${slow(40)}`)).toBeUndefined();
		expect(clock.passed).toBeGreaterThan(2000);
	});

	it("refuses a moved folder named after many slow lookups, with its new place", async () => {
		const result = await call(`touch ${slow(40)} ${layout.oldWorktree}/a.txt`);

		expect(clock.passed).toBeGreaterThan(2000);
		expect(result).toMatchObject({ block: true, reason: expect.stringContaining(layout.newRoot) });
	});

	it("refuses the call when one lookup never answers, also after slow ones, and says it can be sent again", async () => {
		const hanging = join(project, "HANG");

		const result = await call(`touch ${slow(20)} ${hanging}`);

		expect(result).toMatchObject({ block: true, reason: expect.stringContaining(hanging) });
		expect(result?.reason).toContain("did not finish within 2 seconds");
		expect(result?.reason).toContain("can be sent again");
	});

	it("refuses at the first lookup that fails, without waiting for the others", async () => {
		const stuck = Array.from({ length: 10 }, (_, index) => join(project, `STUCK${index}`)).join(" ");

		// No time passes on the fake clock, so waiting for one of the others would never end.
		expect(await call(`cat /dev/tty ${stuck}`)).toMatchObject({
			block: true,
			reason: expect.stringContaining("EBADF"),
		});
	});

	it("does not run a call that was stopped during its check", async () => {
		const stop = new AbortController();
		const checked = call(`touch ${slow(40)}`, stop.signal);
		stop.abort();

		expect(await checked).toMatchObject({ block: true });
	});

	it("starts no further lookup once the call is stopped, and none for a call that already was", async () => {
		expect(await call(`touch ${slow(3)}`, AbortSignal.abort())).toMatchObject({ block: true });
		expect(clock.lookups).toBe(0);

		const stop = new AbortController();
		const checked = call(`touch ${slow(40)}`, stop.signal);
		stop.abort();
		await checked;
		const atTheEnd = clock.lookups;
		await vi.advanceTimersByTimeAsync(10_000);

		expect(clock.lookups).toBe(atTheEnd);
	});

	it.each(["/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/fd/3"])(
		"runs a command that names its own %s, which this process cannot look up",
		async (stream) => {
			expect(await call(`echo hi | cat ${stream}`)).toBeUndefined();
		},
	);

	it.each(["/dev/fd/../fd/3", "/dev/stdin/x", "/dev/fd/3x", "/dev/tty"])("still checks %s", async (path) => {
		expect(await call(`cat ${path}`)).toMatchObject({ block: true, reason: expect.stringContaining("EBADF") });
	});
});
