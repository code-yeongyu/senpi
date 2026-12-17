import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// senpi#8843: a transcript lock holder killed at any instant leaves no lock or a lock that names it, never an
// owner-less one, so the next opener reclaims it. Taking the lock as a directory and recording its owner in a second
// step (and removing the record before the directory) left an owner-less lock whenever the kill fell between the two.
const sessionFileLock = new URL("../../../src/core/session-file-lock.ts", import.meta.url).pathname;
const KILLS = 15;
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
	const dir = makeTempDir(join(tmpdir(), "killed-holder-"));
	const owner = SessionManager.create(dir, dir);
	await owner.persistHeaderNow();
	const file = owner.getSessionFile();
	if (!file) throw new Error("expected a session file");
	owner.dispose();
	return realpathSync(file);
}

type Holder = "sync" | "async";

async function churning(file: string, holder: Holder) {
	const loop = {
		sync: `for (;;) lockTranscript(file)();`,
		async: `for (;;) await withTranscriptLock(file, async () => {});`,
	}[holder];
	const script = `
		const { lockTranscript, withTranscriptLock } = await import(${JSON.stringify(sessionFileLock)});
		const file = ${JSON.stringify(file)};
		lockTranscript(file)();
		process.stdout.write("churning\\n");
		${loop}
	`;
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	children.push(child);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	expect((await lines.next()).value).toBe("churning");
	return child;
}

function appendAfter(file: string) {
	const manager = SessionManager.open(file);
	try {
		return manager.appendCustomEntry("after-kill", {});
	} finally {
		manager.dispose();
	}
}

describe("a killed transcript lock holder never leaves an owner-less lock (senpi#8843)", () => {
	it.each<Holder>(["sync", "async"])(
		"reopens the session after the %s holder is killed mid-churn, every time",
		async (holder) => {
			const file = await started();
			for (let kill = 0; kill < KILLS; kill += 1) {
				const child = await churning(file, holder);
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;

				expect({ kill, appended: appendAfter(file) }).toEqual({ kill, appended: expect.any(String) });
				expect(existsSync(`${file}.lock`)).toBe(false);
			}
			// A kill between writing the record and publishing it may leave its private temp file; nothing else.
			const left = readdirSync(dirname(file)).filter(
				(name) => name.startsWith(`${basename(file)}.lock`) && !name.endsWith(".tmp"),
			);
			expect(left).toEqual([]);
		},
		120_000,
	);
});
