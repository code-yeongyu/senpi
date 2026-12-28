import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage, FileAuthStorageBackend } from "../../../src/core/auth-storage.ts";
import { LocalCredentialStoreBusyError } from "../../../src/core/lockfile-policy.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function holder(unreaped = false) {
	const dir = mkdtempSync(join(tmpdir(), "refresh-crash-"));
	const path = join(dir, "auth.json");
	const fixture = { type: "oauth", access: "access-fixture", refresh: "refresh-fixture", expires: 1 };
	writeFileSync(path, JSON.stringify({ fixture }), { mode: 0o600 });
	const root = resolve(import.meta.dirname, "../../../../..");
	const child = spawn(
		unreaped ? "sh" : "bun",
		[
			...(unreaped ? ["-c", 'exec 3<&0; bun "$@" <&3 & exec sleep 60 >/dev/null', "parent"] : []),
			"--tsconfig-override",
			join(root, "tsconfig.json"),
			join(import.meta.dirname, "refresh-lock-holder.mjs"),
			path,
		],
		{
			env: { PATH: process.env.PATH, HOME: dir, SENPI_CODING_AGENT_DIR: dir },
			stdio: ["pipe", "pipe", "inherit"],
		},
	);
	const exited = once(child, "exit");
	const stop = async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exited;
	};
	cleanups.push(async () => {
		await stop();
		rmSync(dir, { recursive: true, force: true });
	});
	const lines = createInterface({ input: child.stdout });
	expect(await Promise.race([once(lines, "line"), exited])).toEqual(["locked"]);
	const name = readdirSync(dir).find((entry) => entry.includes(".refresh-") && entry.endsWith(".lock"));
	if (!name) throw new Error("No refresh lock");
	const lock = join(dir, name);
	const owner = `${lock}.owner`;
	const store = AuthStorage.create(path);
	const enter = (ms: number) =>
		store.withRefreshLock?.("fixture", "default", async () => "entered", { signal: AbortSignal.timeout(ms) });
	return { path, stop, enter, owner, lock };
}

describe.skipIf(process.platform !== "linux")("shared OAuth refresh after a crash", () => {
	it("recovers a dead holder before the stale window with one winner", async () => {
		const { stop, path } = await holder();
		await stop();
		let calls = 0;
		const results = await Promise.all(
			Array.from({ length: 3 }, () =>
				AuthStorage.create(path).refreshOAuthCredential(
					"fixture",
					{
						name: "fixture",
						login: async () => {
							throw new Error("unexpected login");
						},
						toAuth: async () => ({}),
						refresh: async (credential) => {
							calls++;
							return { ...credential, expires: Date.now() + 3_600_000 };
						},
					},
					AbortSignal.timeout(2_000),
				),
			),
		);
		expect(results.every((item) => item && item.expires > Date.now())).toBe(true);
		expect(calls).toBe(1);
	});

	it("takes over while the killed holder is still a zombie", async () => {
		const { owner, enter } = await holder(true);
		const pid = JSON.parse(readFileSync(owner, "utf8")).pid;
		expect(pid).toBeGreaterThan(1);
		process.kill(pid, "SIGKILL");
		const state = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
		await expect.poll(state).toBe("Z");
		await expect(enter(2_000)).resolves.toBe("entered");
		expect(state()).toBe("Z");
	});

	it("reports local contention to a synchronous writer during the guarded recheck", async () => {
		const { path, owner, stop, enter } = await holder();
		const dead = JSON.parse(readFileSync(owner, "utf8")).pid;
		await stop();
		const sync = new FileAuthStorageBackend(path);
		let failure: unknown;
		const kill = process.kill.bind(process);
		const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === dead && signal === 0 && existsSync(`${path}.lock`)) {
				try {
					sync.withLock(() => ({ result: undefined }));
				} catch (error) {
					failure = error;
				}
			}
			return kill(pid, signal);
		});
		try {
			await expect(enter(2_000)).resolves.toBe("entered");
			expect(failure).toBeInstanceOf(LocalCredentialStoreBusyError);
		} finally {
			probe.mockRestore();
		}
	});

	it("leaves a live holder alone until the age rule frees its lock", async () => {
		const { lock, enter } = await holder();
		await expect(enter(350)).rejects.toMatchObject({ name: "TimeoutError" });
		// A live pid does not prove that anything in it still holds the lock: a session worker may have been terminated.
		utimesSync(lock, new Date(0), new Date(0));
		await expect(enter(2_000)).resolves.toBe("entered");
	});

	it.each(["legacy", "foreign", "boot", "directory", "reused", "unreadable", "missing"])(
		"checks %s ownership before early removal",
		async (kind) => {
			const { stop, owner, lock, enter } = await holder();
			expect(statSync(owner).mode & 0o777).toBe(0o600);
			await stop();
			const saved = JSON.parse(readFileSync(owner, "utf8"));
			if (kind === "legacy") {
				const { token, pid, processStartedAtMs } = saved;
				writeFileSync(owner, JSON.stringify({ token, pid, processStartedAtMs }));
			} else if (kind === "foreign") {
				writeFileSync(owner, JSON.stringify({ ...saved, pidNamespace: "pid:[0]" }));
			} else if (kind === "boot") {
				const exactStart = saved.exactStart.replace(saved.boot, "another-boot");
				writeFileSync(owner, JSON.stringify({ ...saved, boot: "another-boot", exactStart }));
			} else if (kind === "directory") {
				writeFileSync(owner, JSON.stringify({ ...saved, directory: "another directory" }));
			} else if (kind === "missing") {
				rmSync(owner);
			} else if (kind === "unreadable") {
				writeFileSync(owner, "{");
			} else {
				writeFileSync(
					owner,
					JSON.stringify({ ...saved, pid: process.pid, exactStart: saved.exactStart?.replace(/:\d+$/, ":0") }),
				);
				await expect(enter(2_000)).resolves.toBe("entered");
				return;
			}
			await expect(enter(350)).rejects.toMatchObject({ name: "TimeoutError" });
			utimesSync(lock, new Date(0), new Date(0));
			await expect(enter(2_000)).resolves.toBe("entered");
		},
	);
});
