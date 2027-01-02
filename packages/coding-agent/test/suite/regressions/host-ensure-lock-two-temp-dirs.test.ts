import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	registerTuiEndpoint,
	unregisterTuiEndpointSync,
} from "../../../src/modes/interactive/session-control-registry.ts";
import { acquireHostEnsureLock, hostEnsureLockTarget } from "../../../src/modes/rpc/host-ensure-lock.ts";
import { acquireOwnershipSafeLock } from "../../../src/modes/rpc/ownership-safe-lock.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";

// The ensure lock lived only in the temp directory. A service with its own /tmp and a shell see different ones, so both
// got the lock of one socket and could start, hand off or remove the same host at once.
describe.skipIf(process.platform === "win32")("the ensure lock of one socket", () => {
	const savedTmpdir = process.env.TMPDIR;
	let root: string;
	let socketDir: string;
	let socket: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "ensure-lock-two-"));
		for (const name of ["a", "b", "rpc"]) mkdirSync(join(root, name));
		socketDir = join(root, "rpc");
		socket = join(socketDir, "host.sock");
	});

	afterEach(() => {
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
		rmSync(root, { recursive: true, force: true });
	});

	/** As a process whose temp directory is `name` takes it. The path is read before the first await. */
	function acquireFrom(name: string, waitMs = 200): Promise<() => Promise<void>> {
		process.env.TMPDIR = join(root, name);
		return acquireHostEnsureLock(socket, waitMs);
	}

	async function takeOnce(name: string): Promise<void> {
		const release = await acquireFrom(name);
		await release();
	}

	/** As an engine from before the lock beside the socket takes it. */
	async function acquireAsOlderEngine(name: string): Promise<() => Promise<void>> {
		process.env.TMPDIR = join(root, name);
		const target = hostEnsureLockTarget(socket);
		mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
		return acquireOwnershipSafeLock(`${target}.lock`, { retries: { retries: 2, minTimeout: 20, maxTimeout: 100 } });
	}

	const busy = /busy|locked/i;

	it("is one lock for two processes with different temp directories, and leaves no file at the socket", async () => {
		const release = await acquireFrom("a");
		await expect(acquireFrom("b")).rejects.toThrow(busy);
		// A journal beside it would be shared by the two files a replaced lock has for a moment.
		expect(readdirSync(socketDir)).toEqual(["host.sock.ensure.lock"]);
		await release();
		expect(readdirSync(socketDir)).toEqual([]);
		await takeOnce("b");
		expect(readdirSync(socketDir)).toEqual([]);
	});

	it("keeps its file while the socket is there, and removes it with the socket", async () => {
		writeFileSync(socket, "");
		await takeOnce("a");
		const first = statSync(`${socket}.ensure.lock`).ino;
		await takeOnce("b");
		expect(statSync(`${socket}.ensure.lock`).ino).toBe(first);
		const release = await acquireFrom("a");
		rmSync(socket);
		await release();
		expect(readdirSync(socketDir)).toEqual([]);
	});

	it("changes hands between processes without two holders and without an error", async () => {
		const source = `
			import { mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
			import { acquireHostEnsureLock } from ${JSON.stringify(new URL("../../../src/modes/rpc/host-ensure-lock.ts", import.meta.url).href)};
			const [socket, worker] = process.argv.slice(1);
			for (let round = 0; round < 15; round++) {
				const release = await acquireHostEnsureLock(socket, 20_000);
				mkdirSync(socket + ".held"); // throws while another process is inside
				if ((round + Number(worker)) % 3 === 0) writeFileSync(socket, "");
				else rmSync(socket, { force: true });
				rmdirSync(socket + ".held");
				await release();
			}
			rmSync(socket, { force: true });
		`;
		const workers = [0, 1, 2, 3].map(async (worker) => {
			const temp = join(root, `worker-${worker}`);
			mkdirSync(temp);
			const child = spawn(process.execPath, ["-e", source, socket, String(worker)], {
				env: { ...hostSpawnEnv(), TMPDIR: temp },
				stdio: ["ignore", "ignore", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => {
				stderr += String(chunk);
			});
			const [code] = await once(child, "close");
			return code === 0 ? "" : stderr;
		});
		expect(await Promise.all(workers)).toEqual(["", "", "", ""]);
	});

	it("excludes an older engine and is excluded by one", async () => {
		const release = await acquireFrom("a");
		await expect(acquireAsOlderEngine("a")).rejects.toThrow(busy);
		await release();
		const releaseOlder = await acquireAsOlderEngine("a");
		await expect(acquireFrom("a")).rejects.toThrow(busy);
		await releaseOlder();
		await takeOnce("a");
	});

	it("is held by one of many waiters at a time, although each holder removes the file they wait on", async () => {
		let holders = 0;
		let most = 0;
		await Promise.all(
			Array.from({ length: 24 }, async (_, index) => {
				const release = await acquireFrom(index % 2 === 0 ? "a" : "b", 20_000);
				most = Math.max(most, ++holders);
				await new Promise((resolve) => setImmediate(resolve));
				holders--;
				await release();
			}),
		);
		expect(most).toBe(1);
		expect(readdirSync(socketDir)).toEqual([]);
	});

	it("goes with the socket of a terminal that ends without disposing its endpoint", async () => {
		const entry = await registerTuiEndpoint({ agentDir: join(root, "agent"), socket, instanceId: "terminal" });
		writeFileSync(socket, "");
		await takeOnce("a");
		expect(readdirSync(socketDir)).toEqual(["host.sock", "host.sock.ensure.lock"]);
		unregisterTuiEndpointSync(entry);
		expect(readdirSync(socketDir)).toEqual([]);
	});

	it("is free again after a holder died with its file in place, also with an empty one", async () => {
		writeFileSync(`${socket}.ensure.lock`, "", { mode: 0o600 });
		await takeOnce("a");
		await takeOnce("b");
		expect(readdirSync(socketDir)).toEqual([]);
	});

	it("refuses a link planted at its name, writing nothing through it, and lets go of the other lock", async () => {
		const elsewhere = join(root, "elsewhere");
		symlinkSync(elsewhere, `${socket}.ensure.lock`);
		await expect(acquireFrom("a")).rejects.toThrow("host_lock_file_unsafe");
		expect(readdirSync(root)).not.toContain("elsewhere");
		await (
			await acquireAsOlderEngine("a")
		)();
	});

	it("does not bring back a socket directory that is gone, unless a host is about to start there", async () => {
		rmSync(socketDir, { recursive: true });
		await takeOnce("a");
		expect(readdirSync(root)).not.toContain("rpc");
		const release = await acquireHostEnsureLock(socket, 200, { createDirectory: true });
		await expect(acquireFrom("b")).rejects.toThrow(busy);
		await release();
	});
});
