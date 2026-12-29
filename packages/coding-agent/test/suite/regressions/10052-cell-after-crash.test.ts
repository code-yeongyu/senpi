import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getMessageText } from "../harness.ts";

/** senpi#10052, with the real program: it is killed while a cell runs in the background, and opened again. */

let cwd: string;
const running = new Set<ChildProcessWithoutNullStreams>();

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "cell-crash-"));
	mkdirSync(join(cwd, ".senpi", "agent"), { recursive: true });
});

afterEach(async () => {
	for (const child of running) {
		child.kill("SIGKILL");
		await once(child, "exit");
	}
	rmSync(cwd, { recursive: true, force: true });
});

function start(...args: string[]): ChildProcessWithoutNullStreams {
	const cli = resolve(import.meta.dirname, "../../../src/cli.ts");
	const provider = join(import.meta.dirname, "10052-cell-crash-provider.ts");
	const model = ["--provider", "crash-test", "--model", "offline", "--permission-preset", "full-access"];
	const child = spawn("bun", [cli, "-e", provider, ...model, ...args], {
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			TMPDIR: cwd,
			SENPI_CODING_AGENT_DIR: join(cwd, "agent"),
			PI_OFFLINE: "1",
		},
	});
	running.add(child);
	child.once("exit", () => running.delete(child));
	child.stdout.resume();
	child.stderr.pipe(process.stderr, { end: false });
	return child;
}

/** Resolves once the provider wrote `name`; rejects when the program ends before it. */
async function written(child: ChildProcessWithoutNullStreams, name: string): Promise<void> {
	const watcher = watch(cwd);
	const there = Promise.withResolvers<void>();
	const look = () => {
		if (existsSync(join(cwd, name))) there.resolve();
	};
	watcher.on("change", look);
	child.once("exit", () => there.reject(new Error(`the program ended before ${name}`)));
	look();
	try {
		await there.promise;
	} finally {
		watcher.close();
	}
}

/** Resolves at the next event of this type the program prints. */
async function event(child: ChildProcessWithoutNullStreams, type: string): Promise<void> {
	const seen = Promise.withResolvers<void>();
	let rest = "";
	const read = (data: Buffer) => {
		const lines = (rest + data.toString()).split("\n");
		rest = lines.pop() ?? "";
		if (lines.some((line) => line.startsWith(`{"type":"${type}"`))) seen.resolve();
	};
	child.stdout.on("data", read);
	child.once("exit", () => seen.reject(new Error(`the program ended before ${type}`)));
	try {
		await seen.promise;
	} finally {
		child.stdout.off("data", read);
	}
}

async function kill(child: ChildProcessWithoutNullStreams): Promise<void> {
	const exit = once(child, "exit");
	child.kill("SIGKILL");
	expect(await exit).toEqual([null, "SIGKILL"]);
}

function noticesIn(name: string): string[] {
	const messages: unknown[] = JSON.parse(readFileSync(join(cwd, name), "utf8"));
	return messages.map(getMessageText).filter((text) => text.includes("was still running when the process"));
}

describe.skipIf(process.platform === "win32")("a cell left in the background by a killed process", () => {
	const say = (child: ChildProcessWithoutNullStreams, command: object) =>
		child.stdin.write(`${JSON.stringify(command)}\n`);

	/** Asks for the letter, then for something else while the letter's cell runs; the cell goes on in the background. */
	async function askTwice(second: string) {
		const engine = start("--mode", "rpc");
		const answered = event(engine, "agent_end");
		answered.catch(() => undefined);
		say(engine, { id: "1", type: "prompt", message: "send the letter to Kim" });
		await written(engine, "started");
		say(engine, { id: "2", type: "steer", message: second });
		await written(engine, "detached");
		expect(noticesIn("detached")).toEqual([]);
		return { engine, answered };
	}

	it("the session, opened again, answers for it by itself when the second message had its answer", async () => {
		const { engine, answered } = await askTwice("answer me: what time is it?");
		await answered;
		await kill(engine);

		const next = start("--mode", "rpc", "--continue");
		await written(next, "request");
		expect(noticesIn("request")).toHaveLength(1);
		expect(noticesIn("request")[0]).toContain("send the letter");
	});

	it("a session cut in the middle of an answer waits for the person, and the next request names it", async () => {
		const { engine } = await askTwice("what time is it?");
		await kill(engine);

		const next = start("--mode", "rpc", "--continue");
		await event(next, "session_notice");
		expect(existsSync(join(cwd, "request"))).toBe(false);
		say(next, { id: "3", type: "prompt", message: "and now?" });
		await written(next, "request");
		expect(noticesIn("request")).toHaveLength(1);
	});

	it("a print run reads it with its own prompt", async () => {
		writeFileSync(join(cwd, ".senpi", "agent", "codemode.json"), JSON.stringify({ cellTimeoutSeconds: 1 }));
		const engine = start("-p", "send the letter to Kim");
		engine.stdin.end();
		await written(engine, "detached");
		await kill(engine);

		const next = start("--continue", "-p", "and now?");
		next.stdin.end();
		expect(await once(next, "exit")).toEqual([0, null]);
		expect(noticesIn("request")).toHaveLength(1);
	});
});
