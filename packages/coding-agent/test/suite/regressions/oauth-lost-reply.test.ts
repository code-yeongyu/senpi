import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";

it.skipIf(process.platform !== "linux")(
	"retires the grant once when the writer dies after the provider replied",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "lost-reply-"));
		const path = join(dir, "auth.json");
		const fixture = { type: "oauth", access: "old", refresh: "original", expires: 1 };
		writeFileSync(path, JSON.stringify({ fixture }), { mode: 0o600 });
		const root = resolve(import.meta.dirname, "../../../../..");
		const child = spawn(
			"bun",
			["--tsconfig-override", join(root, "tsconfig.json"), join(import.meta.dirname, "oauth-lost-reply.mjs"), path],
			{
				env: { PATH: process.env.PATH, HOME: dir, SENPI_CODING_AGENT_DIR: dir },
				stdio: ["pipe", "pipe", "inherit"],
			},
		);
		const exited = once(child, "exit");
		try {
			const lines = createInterface({ input: child.stdout });
			expect(await Promise.race([once(lines, "line"), exited])).toEqual(["answered"]);
			child.kill("SIGKILL");
			expect(await exited).toEqual([null, "SIGKILL"]);
			const read = () => JSON.parse(readFileSync(path, "utf8")).fixture;
			expect(read().pendingOAuthRefresh).toEqual({ default: expect.stringMatching(/^[a-f0-9]{64}$/) });
			// Let the previous lock policy admit the waiter too; this test owns the saved login, not the lock.
			const lock = readdirSync(dir).find((name) => name.includes(".refresh-") && name.endsWith(".lock"));
			if (lock) utimesSync(join(dir, lock), new Date(0), new Date(0));
			let calls = 0;
			const attempt = () =>
				AuthStorage.create(path).refreshOAuthCredential(
					"fixture",
					{
						name: "fixture",
						login: async () => {
							throw new Error("unexpected login");
						},
						toAuth: async () => ({}),
						refresh: async () => {
							calls++;
							throw new Error("invalid_grant: refresh token already used");
						},
					},
					AbortSignal.timeout(2_000),
				);
			await expect(attempt()).rejects.toThrow(/fixture.*default.*interrupted.*\/login fixture/);
			await expect(attempt()).rejects.toThrow(/fixture.*default.*interrupted.*\/login fixture/);
			expect(calls).toBe(1);
			expect(read()).toMatchObject({ access: "old", refresh: "" });
			expect(statSync(path).mode & 0o777).toBe(0o600);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
