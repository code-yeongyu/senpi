import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { bunReleaseExternalFlags } from "./bun-release-externals.mjs";

// Embedders (oh-my-openagent's standalone binary) compile the published bundle, not the sources. The session worker
// is its own isolate there and must find the real Bun runtime modules (oh-my-openagent#16291).
const repo = resolve(import.meta.dir, "..");
const bundle = join(repo, "packages/coding-agent/dist/bundle");
const scratch = mkdtempSync(join(tmpdir(), "senpi-standalone-worker-"));
const binary = join(scratch, process.platform === "win32" ? "senpi.exe" : "senpi");

let answer: unknown;

beforeAll(async () => {
	const worker = join(bundle, "session-worker.js");
	const entry = `./${relative(repo, worker).replaceAll("\\", "/")}`;
	const result = spawnSync(process.execPath, [
		"build", "--compile", "--splitting", "--format=esm", `--root=${repo}`, ...bunReleaseExternalFlags,
		`--define=SENPI_RPC_SESSION_WORKER_ENTRY=${JSON.stringify(entry)}`,
		join(bundle, "cli.js"), worker, "--outfile", binary,
	], { cwd: repo, encoding: "utf8", timeout: 120_000 });
	expect(result.status, result.stderr).toBe(0);
	answer = await openSession();
}, 190_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Starts a stdio multi-session host, whose sessions run in workers by default, and returns its open_session answer. */
async function openSession(): Promise<unknown> {
	const agentDir = join(scratch, "agent");
	const cwd = join(scratch, "work");
	for (const dir of [agentDir, cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "none",
		models: [{ id: "m1", name: "m1", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	} } }));
	await using host = Bun.spawn(
		[binary, "--mode", "rpc", "--multi-session", "--approve", "--offline", "--session-dir", join(scratch, "sessions"), "--model", "mock/m1"],
		{
			cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 60_000,
			env: { PATH: process.env["PATH"], SystemRoot: process.env["SystemRoot"], HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TEMP: scratch, SENPI_CODING_AGENT_DIR: agentDir },
		},
	);

	host.stdin.write(`${JSON.stringify({ id: "open", type: "open_session", cwd })}\n`);
	host.stdin.flush();

	let text = "";
	for await (const chunk of host.stdout.pipeThrough(new TextDecoderStream())) {
		text += chunk;
		const line = text.split("\n").slice(0, -1).find((candidate) => candidate.includes('"id":"open"'));
		if (line !== undefined) return JSON.parse(line);
	}
	throw new Error(`the host ended without answering open_session: ${text.slice(0, 500)}`);
}

test("a standalone binary compiled from the bundle opens a session in the worker runtime", () => {
	expect(answer).toMatchObject({ command: "open_session", success: true });
});
