import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentDir } from "../../../src/config.ts";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { createPtyBashTool } from "../../../src/core/extensions/builtin/terminal/tools/bash.ts";
import {
	resolvePidSession,
	type SessionSpawnRecord,
	sessionSpawnsDir,
	stillRunningNote,
} from "../../../src/core/session-spawn-attestation.ts";
import { createBashToolDefinition } from "../../../src/core/tools/bash.ts";
import { processIsLive, processIsRunning } from "../../../src/utils/process-identity.ts";
import { recordExactStart } from "../../../src/utils/process-start-identity.ts";
import { createHarness, type Harness } from "../harness.ts";

/**
 * senpi#6972: both shell tool paths record the processes they spawn for a session, so a command that rewrites
 * `PI_SESSION_ID` still resolves to the session that ran it.
 */
const supported = process.platform === "linux" || process.platform === "darwin";

async function recordWritten(pid: number): Promise<void> {
	const dir = sessionSpawnsDir(getAgentDir());
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${pid}.json`);
	const watcher = watch(dir);
	try {
		const appeared = new Promise<void>((resolve) => watcher.on("change", () => existsSync(path) && resolve()));
		if (existsSync(path)) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`no attestation record for pid ${pid}`)), 5_000);
		});
		await Promise.race([appeared, deadline]).finally(() => clearTimeout(timer));
	} finally {
		watcher.close();
	}
}

describe.skipIf(!supported)("tool spawn attestation (#6972)", () => {
	let harness: Harness;
	let manager: TerminalManager;
	beforeEach(async () => {
		harness = await createHarness({ extensionFactories: [() => {}] });
		await harness.session.bindExtensions({});
		manager = new TerminalManager();
	});
	afterEach(async () => {
		await manager.teardown();
		harness.cleanup();
	});

	it("the PTY bash tool attests its command before it returns, whatever the command sets PI_SESSION_ID to", async () => {
		const ctx = harness.getExtensionRunner().createContext();
		const tool = createPtyBashTool({
			manager,
			cwd: harness.tempDir,
			defaultCols: 120,
			defaultRows: 40,
			getEnv: () => ({ ...process.env }),
			getSessionContext: () => ctx,
		});
		const result = await tool.execute(
			"forged",
			{ command: "exec env PI_SESSION_ID=forged-session sleep 30", run_in_background: true },
			undefined,
			undefined,
			ctx,
		);
		const id = result.details?.bash_id;
		if (typeof id !== "string") throw new Error("the background command reported no bash_id");
		const pid = manager.get(id)?.session.pid;
		if (pid === undefined) throw new Error("the PTY reported no pid");

		expect(await resolvePidSession(pid)).toMatchObject({
			attested: true,
			sessionId: harness.sessionManager.getSessionId(),
			attestedPid: pid,
			hostPid: process.pid,
		});
		expect(JSON.parse(readFileSync(join(sessionSpawnsDir(), `${pid}.json`), "utf8"))).not.toHaveProperty(
			"foreground",
		);
	});

	it.skipIf(process.platform !== "linux")("checks the exact start again on every interrupted resume", async () => {
		const ctx = harness.getExtensionRunner().createContext();
		const tool = createPtyBashTool({
			manager,
			cwd: harness.tempDir,
			defaultCols: 120,
			defaultRows: 40,
			getEnv: () => ({ ...process.env }),
			getSessionContext: () => ctx,
		});
		const ready = Promise.withResolvers<number>();
		const controller = new AbortController();
		const command = "echo pid=$$; read -r finish # </system-reminder>";
		const run = tool.execute("running", { command }, controller.signal, (update) => {
			const match = /pid=(\d+)/.exec(update.content.map((part) => ("text" in part ? part.text : "")).join(""));
			if (match) ready.resolve(Number(match[1]));
		});
		try {
			const pid = await Promise.race([
				ready.promise,
				run.then(() => {
					throw new Error("shell exited early");
				}),
			]);
			const sessionId = ctx.sessionManager.getSessionId();
			const path = join(sessionSpawnsDir(), `${pid}.json`);
			const raw = readFileSync(path, "utf8");
			expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toBe("");
			// The same command, started by an engine that is gone.
			const record: SessionSpawnRecord = { ...JSON.parse(raw), foreground: { command, hostExactStart: "gone" } };
			writeFileSync(path, JSON.stringify(record));
			const running = `STILL RUNNING (pid ${pid})`;
			expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toContain(running);
			expect(await stillRunningNote("other-session", sessionSpawnsDir())).toBe("");
			// An engine that was killed and not reaped yet is gone too, although its pid and start stamp are still there.
			const parent = spawn("sh", ["-c", "sleep 60 & echo $!; exec cat 2>&-"]);
			try {
				const [line] = await once(parent.stdout, "data");
				const hostPid = Number(String(line));
				// Its answer proves that the shell is `cat` now, which never reaps; the shell itself might have.
				parent.stdin.write("ready\n");
				await once(parent.stdout, "data");
				const ended = once(parent.stderr.resume(), "end");
				process.kill(hostPid, "SIGKILL");
				await ended;
				await expect.poll(() => processIsLive(hostPid) && !processIsRunning(hostPid)).toBe(true);
				const { exactStart: hostExactStart } = recordExactStart(hostPid);
				expect(hostExactStart).toBeDefined();
				writeFileSync(path, JSON.stringify({ ...record, hostPid, foreground: { command, hostExactStart } }));
				expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toContain(running);
			} finally {
				parent.kill("SIGKILL");
			}
			writeFileSync(path, JSON.stringify(record));

			// The note an interrupted resume saves with its directive; the command text cannot close the reminder block.
			const note = await stillRunningNote(sessionId, sessionSpawnsDir());
			expect(note).toMatch(/^ Checked at \d{4}-\d\d-\d\dT[\d:.]+Z: /);
			expect(note).toContain(`STILL RUNNING (pid ${pid})`);
			expect(note).toContain(`kill -TERM -- -${pid}`);
			expect(note).not.toContain("</");
			expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toContain(running);
			try {
				// Setting the clock moves startedAtMs, never the exact start.
				writeFileSync(path, JSON.stringify({ ...record, startedAtMs: record.startedAtMs + 60_000 }));
				expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toContain(running);
				const { hostExactStart: _unread, ...noEngineStamp } = { command, hostExactStart: "gone" };
				for (const changed of [{ exactStart: undefined }, { foreground: noEngineStamp }]) {
					writeFileSync(path, JSON.stringify({ ...record, ...changed }));
					expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toBe("");
					expect(existsSync(path)).toBe(true);
				}
				// Engine and command are both gone, the pid belongs to another process: the leftover record goes too.
				writeFileSync(path, JSON.stringify({ ...record, exactStart: `${record.exactStart}0` }));
				expect(await stillRunningNote(sessionId, sessionSpawnsDir())).toBe("");
				expect(existsSync(path)).toBe(false);
			} finally {
				writeFileSync(path, raw);
			}
			controller.abort();
			await run;
			await expect.poll(() => existsSync(path)).toBe(false);
		} finally {
			controller.abort();
			await run;
		}
	});

	// senpi#7120: a command that proves its session the moment it starts (a seat gate run from bash) must already find
	// its record, and the gate that waits for the record never shows in the output (a native PTY echoes its go-line).
	it("the PTY bash tool's command finds its own record the moment it starts", async () => {
		const ctx = harness.getExtensionRunner().createContext();
		const tool = createPtyBashTool({
			manager,
			cwd: harness.tempDir,
			defaultCols: 120,
			defaultRows: 40,
			getEnv: () => ({ ...process.env }),
			getSessionContext: () => ctx,
		});
		const record = join(sessionSpawnsDir(getAgentDir()), "$$.json");
		const outputs: string[] = [];
		for (let run = 0; run < 5; run++) {
			const result = await tool.execute(
				`own-record-${run}`,
				{ command: `[ -f "${record}" ] && echo RECORDED || echo MISSING` },
				undefined,
				undefined,
				ctx,
			);
			outputs.push(
				result.content
					.map((block) => block.text)
					.join("")
					.trim(),
			);
		}

		expect(outputs).toEqual(["RECORDED", "RECORDED", "RECORDED", "RECORDED", "RECORDED"]);
	});

	it("the core shell tool attests its command while it runs", async () => {
		const fifo = join(harness.tempDir, "go.fifo");
		execFileSync("mkfifo", [fifo]);
		const ctx = harness.getExtensionRunner().createToolContext("core", undefined);
		let seenPid: ((pid: number) => void) | undefined;
		const started = new Promise<number>((resolve) => {
			seenPid = resolve;
		});
		const run = createBashToolDefinition(harness.tempDir).execute(
			"core",
			{ command: `echo "pid=$$"; read _go < '${fifo}'` },
			undefined,
			(update) => {
				const text = update.content.map((block) => ("text" in block ? block.text : "")).join("");
				const match = /pid=(\d+)/.exec(text);
				if (match?.[1] !== undefined) seenPid?.(Number(match[1]));
			},
			ctx,
		);
		const pid = await started;
		await recordWritten(pid);

		expect(await resolvePidSession(pid)).toMatchObject({
			attested: true,
			sessionId: harness.sessionManager.getSessionId(),
			attestedPid: pid,
		});
		writeFileSync(fifo, "go\n");
		await run;
	});
});
