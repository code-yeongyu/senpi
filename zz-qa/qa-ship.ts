// senpi#10133 on a real PC: the bundled shell 1.1.3 runs first again. Run by qa-ship.ps1 with Bun, from
// packages/coding-agent of the commit under test.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLocalBashOperations } from "./src/core/tools/bash.ts";
import { getShellConfig } from "./src/utils/shell.ts";

const [mode = "all", dir = ""] = process.argv.slice(2);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const posix = (path: string) => path.replaceAll("\\", "/");
const run = (command: string, signal?: AbortSignal, shellPath?: string) => {
	let output = "";
	return createLocalBashOperations(shellPath === undefined ? {} : { shellPath })
		.exec(command, process.cwd(), { onData: (data) => (output += data), ...(signal ? { signal } : {}) })
		.then(({ exitCode }) => `exit ${exitCode} ${output.trim()}`, (error: Error) => error.message);
};
const isAlive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

if (mode === "all") {
	let failed = 0;
	const check = (name: string, isGood: boolean, detail: string) => {
		if (!isGood) failed++;
		console.log(`QA ${isGood ? "PASS" : "FAIL"} ${name}: ${detail}`);
	};
	// No setting: neither variable, and no settings.json is read here.
	const env = { ...process.env };
	for (const name of Object.keys(env)) if (/^SENPI_(GIT_BASH_PATH|WINDOWS_SHELL)$/i.test(name)) delete env[name];
	const child = (what: string, extra: Record<string, string> = {}) => {
		const own = mkdtempSync(join(tmpdir(), "qa-server-"));
		const { stdout, stderr } = spawnSync(process.execPath, [import.meta.filename, what, own], { encoding: "utf8", env: { ...env, ...extra } });
		rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		const line = stdout.split("\n").find((text) => text.startsWith("{"));
		if (line === undefined) throw new Error(`${what}: ${stdout}${stderr}`);
		return JSON.parse(line);
	};
	const bundled = createRequire(import.meta.url).resolve(`@code-yeongyu/senpi-shell-win32-${process.arch}/package.json`);
	console.log(`QA machine ${process.platform} ${process.arch}, bun ${process.versions.bun}, bundled shell installed: ${existsSync(bundled)}`);
	const { version } = JSON.parse(readFileSync(bundled, "utf8"));
	const isGit = (path: string) => /\\Git\\bin\\bash\.exe$/i.test(path);
	const { shell } = child("shell");
	check("1 without a setting the bundled shell runs, also beside Git Bash", shell === join(dirname(bundled), "bash.exe"), `${version} ${shell}`);
	const system = child("system").shell;
	check("1b shellPath \"system\" gives Git Bash", isGit(system), system);
	const installed = child("shell", { SENPI_WINDOWS_SHELL: "installed" }).shell;
	check("1c SENPI_WINDOWS_SHELL=installed gives Git Bash", isGit(installed), installed);
	const away = `${dirname(bundled)}.away`;
	renameSync(dirname(bundled), away);
	try {
		const fallback = child("shell").shell;
		check("1d Git Bash when the bundled shell is gone", isGit(fallback), fallback);
	} finally {
		renameSync(away, dirname(bundled));
	}
	const left = child("leave");
	check("2 the command with & answers", left.answer === "exit 0 started", `${left.answer}, after ${left.ms} ms`);
	check("3 the server answers the next command", left.next === "exit 0 hello", left.next);
	check("4 the server answers 5 s later", left.later === "exit 0 hello", left.later);
	await wait(1_500);
	check("5 the server ends with senpi", !isAlive(left.pid), `pid ${left.pid}`);
	const stopped = child("abort");
	check("6 a stop ends the server of a running command", stopped.wasAlive && !stopped.isAlive && stopped.answer === "aborted", JSON.stringify(stopped));
	for (const [name, what] of [["bundled", "speed"], ["Git Bash", "speed-system"], ["bundled", "speed"], ["Git Bash", "speed-system"]] as const)
		console.log(`QA speed ${name}: ${JSON.stringify(child(what))}`);
	console.log(failed === 0 ? "QA ALL PASS" : `QA ${failed} FAILED`);
	process.exit(failed === 0 ? 0 : 1);
}

if (mode === "shell" || mode === "system") {
	console.log(JSON.stringify({ shell: (await getShellConfig(mode === "system" ? "system" : undefined)).shell }));
	process.exit(0);
}
if (mode.startsWith("speed")) {
	const shellPath = mode === "speed" ? undefined : "system";
	const times: number[] = [];
	for (let i = 0; i < 26; i++) {
		const from = performance.now();
		const answer = await run("echo hi", undefined, shellPath);
		if (answer !== "exit 0 hi") throw new Error(answer);
		times.push(performance.now() - from);
	}
	const sorted = times.slice(1).sort((a, b) => a - b);
	console.log(JSON.stringify({ first: Math.round(times[0]!), median: Math.round(sorted[12]!), slowest: Math.round(sorted[24]!) }));
	process.exit(0);
}

const at = posix(join(dir, "at.json"));
const server = `const s = require("http").createServer((_, r) => r.end("hello")).listen(0, "127.0.0.1", () => require("fs").writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, port: s.address().port })))`;
const start = `node -e '${server}' '${at}' >/dev/null 2>&1 & while [ ! -s '${at}' ]; do sleep 0.05; done; echo started`;
if (mode === "leave") {
	const from = performance.now();
	const answer = await run(start);
	const ms = Math.round(performance.now() - from);
	const { pid, port } = JSON.parse(readFileSync(at, "utf8"));
	const ask = `node -e 'require("http").get("http://127.0.0.1:${port}", (r) => r.pipe(process.stdout)).on("error", (e) => { console.log(e.code); process.exit(1); })'`;
	const next = await run(ask);
	await wait(5_000);
	console.log(JSON.stringify({ answer, ms, pid, next, later: await run(ask) }));
} else {
	const stop = new AbortController();
	const work = run(`${start}; wait`, stop.signal);
	while (!existsSync(at) || readFileSync(at, "utf8") === "") await wait(20);
	const { pid } = JSON.parse(readFileSync(at, "utf8"));
	const wasAlive = isAlive(pid);
	stop.abort();
	const answer = await work;
	await wait(1_500);
	console.log(JSON.stringify({ answer, wasAlive, isAlive: isAlive(pid) }));
}
process.exit(0);
