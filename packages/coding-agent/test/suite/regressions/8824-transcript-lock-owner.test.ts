import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { ownProcessStartedAtMs } from "../../../src/core/extensions/builtin/terminal/process-identity.ts";
import { lockTranscript, withTranscriptLock } from "../../../src/core/session-file-lock.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// senpi#8824: a transcript lock records its owner, and a lock whose owner is provably gone is reclaimed.
const sessionFileLock = new URL("../../../src/core/session-file-lock.ts", import.meta.url).pathname;
const fileLock = new URL("../../../src/core/file-lock.ts", import.meta.url).pathname;
const children: ChildProcess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode !== null || child.signalCode !== null) continue;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	}
});

async function started() {
	const dir = makeTempDir(join(tmpdir(), "transcript-lock-owner-"));
	const owner = SessionManager.create(dir, dir);
	await owner.persistHeaderNow();
	const file = owner.getSessionFile();
	if (!file) throw new Error("expected a session file");
	owner.dispose();
	return realpathSync(file);
}

type Holder = "sync" | "host" | "async";

function lockingProcess(file: string, holder: Holder) {
	const take = {
		sync: `lockTranscript(file); report("held");`,
		host: `await withSessionStoreLocks(async () => { lockTranscript(file); report("held"); await new Promise(() => {}); });`,
		async: `await withTranscriptLock(file, async () => { report("held"); await new Promise(() => {}); });`,
	}[holder];
	const script = `
		const { lockTranscript, withTranscriptLock } = await import(${JSON.stringify(sessionFileLock)});
		const { withSessionStoreLocks } = await import(${JSON.stringify(fileLock)});
		const file = ${JSON.stringify(file)};
		const report = (line) => process.stdout.write(line + "\\n");
		process.stdin.resume();
		try {
			${take}
		} catch (error) {
			report(error?.code === "ELOCKED" ? "busy" : "failed " + String(error));
			process.exit(0);
		}
	`;
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		stdio: ["pipe", "pipe", "inherit"],
	});
	children.push(child);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	return {
		child,
		report: async () => (await lines.next()).value as string | undefined,
	};
}

async function kill(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
	const exited = once(child, "exit");
	child.kill(signal);
	await exited;
}

/** A pid whose process has exited and been reaped. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await once(child, "exit");
	if (child.pid === undefined) throw new Error("expected a pid");
	return child.pid;
}

function plantLock(file: string, owner?: { pid: number; processStartedAtMs: number }) {
	mkdirSync(`${file}.lock`);
	if (owner) writeFileSync(`${file}.lock.owner`, JSON.stringify({ token: "planted", ...owner }));
}

function appendAfter(file: string) {
	const manager = SessionManager.open(file);
	try {
		return manager.appendCustomEntry("after", {});
	} finally {
		manager.dispose();
	}
}

describe("transcript lock owner (senpi#8824)", () => {
	it.each<Holder>(["sync", "host", "async"])(
		"records the %s holder and reclaims its lock after the holder is killed, so the session reopens",
		async (holder) => {
			const file = await started();
			const locker = lockingProcess(file, holder);
			expect(await locker.report()).toBe("held");
			expect(JSON.parse(readFileSync(`${file}.lock.owner`, "utf8"))).toMatchObject({ pid: locker.child.pid });

			await kill(locker.child);
			expect(existsSync(`${file}.lock`)).toBe(true);

			const reopened = await SessionManager.openAsync(file);
			const id = reopened.appendCustomEntry("after-crash", {});
			reopened.dispose();
			expect(SessionManager.open(file).getLeafId()).toBe(id);
			expect(existsSync(`${file}.lock`)).toBe(false);
			expect(existsSync(`${file}.lock.owner`)).toBe(false);
		},
	);

	it("reclaims a killed holder's lock through the asynchronous writer lock as well", async () => {
		const file = await started();
		const locker = lockingProcess(file, "sync");
		expect(await locker.report()).toBe("held");
		await kill(locker.child);

		await expect(withTranscriptLock(file, async () => "written")).resolves.toBe("written");
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	it("never reclaims a live owner's lock, paused or running", async () => {
		const file = await started();
		const locker = lockingProcess(file, "sync");
		expect(await locker.report()).toBe("held");

		const refused = async () => {
			expect(() => appendAfter(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
			await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
			expect(existsSync(`${file}.lock`)).toBe(true);
		};
		await refused();
		if (process.platform !== "win32") {
			locker.child.kill("SIGSTOP");
			await refused();
		}

		await kill(locker.child);
		expect(appendAfter(file)).toEqual(expect.any(String));
	});

	it("reclaims a lock whose recorded pid now belongs to a process that started at another instant", async () => {
		const file = await started();
		const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		children.push(other);
		await once(other, "spawn");
		if (other.pid === undefined) throw new Error("expected a pid");
		plantLock(file, { pid: other.pid, processStartedAtMs: Date.now() - 86_400_000 });

		expect(appendAfter(file)).toEqual(expect.any(String));
		expect(other.exitCode).toBeNull();
	});

	it("tells this very process from an earlier process that wore its pid", async () => {
		const file = await started();
		plantLock(file, { pid: process.pid, processStartedAtMs: ownProcessStartedAtMs() - 86_400_000 });
		expect(appendAfter(file)).toEqual(expect.any(String));

		plantLock(file, { pid: process.pid, processStartedAtMs: ownProcessStartedAtMs() });
		expect(() => appendAfter(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
		await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
	});

	it("reclaims an ownerless lock only when it predates this boot", async () => {
		const file = await started();
		plantLock(file);
		expect(() => appendAfter(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));

		const beforeBoot = new Date(Date.now() - uptime() * 1000 - 86_400_000);
		utimesSync(`${file}.lock`, beforeBoot, beforeBoot);
		expect(appendAfter(file)).toEqual(expect.any(String));
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	it("lets exactly one of two processes take over a dead owner's lock", async () => {
		const file = await started();
		plantLock(file, { pid: await deadPid(), processStartedAtMs: Date.now() - 60_000 });

		const racers = [lockingProcess(file, "async"), lockingProcess(file, "sync")];
		const reports = await Promise.all(racers.map((racer) => racer.report()));
		expect([...reports].sort()).toEqual(["busy", "held"]);
		const holder = racers[reports.indexOf("held")];
		expect(JSON.parse(readFileSync(`${file}.lock.owner`, "utf8"))).toMatchObject({ pid: holder?.child.pid });
	});

	it("lets exactly one of two writers in one process take over a dead owner's lock", async () => {
		const file = await started();
		plantLock(file, { pid: await deadPid(), processStartedAtMs: Date.now() - 60_000 });

		let open = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		let entered = () => {};
		const holding = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const write = () =>
			withTranscriptLock(file, () => {
				entered();
				return gate;
			});
		const writers = [write(), write()];
		await Promise.all([holding, Promise.race(writers.map((writer) => writer.catch(() => undefined)))]);
		expect(() => lockTranscript(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
		open();

		const settled = await Promise.allSettled(writers);
		expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(settled.find((result) => result.status === "rejected")).toMatchObject({
			reason: expect.objectContaining({ code: "ELOCKED" }),
		});
		expect(existsSync(`${file}.lock`)).toBe(false);
		expect(existsSync(`${file}.lock.owner`)).toBe(false);
	});
});
