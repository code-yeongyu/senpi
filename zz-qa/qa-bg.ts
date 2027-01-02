// senpi#10133: what a command leaves with & in the shell given as SHELL_EXE, through senpi's own bash tool.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBashShellConfig, getBundledShellConfig } from "@earendil-works/pi-agent-core/node";
import { createLocalShellOperations } from "./src/core/tools/bash.ts";
import { killTrackedDetachedChildren } from "./src/utils/shell.ts";

const [mode = "all", exe = "", kind = "", name = "", dir = ""] = process.argv.slice(2);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const node = '"' + (process.env.QA_NODE ?? "node").replaceAll("\\", "/") + '"';
const tick = node + " tick.cjs";
const loop = "while :; do sleep 0.2; echo x >>beat; done >/dev/null 2>&1 &";
const CASES: Record<string, string> = {
	"PROG >log &": tick + " >log 2>&1 &",
	"cd d && PROG &": "mkdir d; cd d && " + node + " ../tick.cjs >/dev/null 2>&1 &",
	"PROG && PROG2 &": "(" + node + " -e 1 && " + tick + ") >/dev/null 2>&1 &",
	"function &": "f() { " + tick + "; }; f >/dev/null 2>&1 &",
	"PROG | tee log &": tick + " | tee log >/dev/null 2>&1 &",
	"PROG | PROG2 >log &": tick + " | " + node + ' -e "process.stdin.pipe(process.stdout)" >log 2>/dev/null &',
	"PROG <<EOF >log &": node + " late.cjs >log 2>/dev/null <<EOF &\n$(" + node + " lines.cjs)\nEOF",
	"117 KB command, <<EOF >log &": node + " late.cjs >log 2>/dev/null <<EOF &\n" + "line of text\n".repeat(9000) + "EOF",
	"(sleep 1; echo x >out) &": "(sleep 1; echo x >out) >/dev/null 2>&1 &",
	"loop &": loop,
	"last command is PROG &": tick + " >/dev/null 2>&1 &",
};
const run = (command: string, options: { signal?: AbortSignal; timeout?: number } = {}) => {
	let output = "";
	const config = kind === "bundled" ? getBundledShellConfig(exe) : getBashShellConfig(exe);
	return createLocalShellOperations("bash", () => ({ ...config, kind: "bash" as const }))
		.exec(command, dir, { onData: (data) => (output += data), ...options })
		.then(
			({ exitCode }) => "exit " + exitCode + " " + output.trim(),
			(error: Error) => error.message,
		);
};
const size = (file: string) => (existsSync(join(dir, file)) ? statSync(join(dir, file)).size : 0);

if (mode === "all") {
	let failed = 0;
	const child = async (what: string, of: string) => {
		const own = mkdtempSync(join(tmpdir(), "qa-bg-"));
		writeFileSync(join(own, "tick.cjs"), "setTimeout(()=>{require('fs').writeFileSync(__dirname+'/out','x');process.stdout.write('tick\\n')},1000);setTimeout(()=>{},2500)");
		writeFileSync(join(own, "late.cjs"), "setTimeout(()=>process.stdin.pipe(process.stdout),900);setTimeout(()=>require('fs').writeFileSync(__dirname+'/out','x'),1000)");
		writeFileSync(join(own, "lines.cjs"), "process.stdout.write('line of text\\n'.repeat(9000))");
		const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
			execFile(process.execPath, [import.meta.filename, what, exe, kind, of, own], { timeout: 60_000 }, (_error, out, err) =>
				resolve({ stdout: out, stderr: err }),
			).stdout?.on("data", function (this: unknown, chunk) {
				// The host is killed from outside, as by the task manager: it cleans nothing up.
				if (what === "killed" && String(chunk).startsWith("{")) process.kill(JSON.parse(String(chunk)).host, "SIGKILL");
			});
		});
		const line = stdout.split("\n").find((text) => text.startsWith("{"));
		const beat = () => (existsSync(join(own, "beat")) ? statSync(join(own, "beat")).size : 0);
		const atEnd = beat();
		await wait(1_200);
		const beatsOn = beat() > atEnd;
		rmSync(own, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
		return { ...(line === undefined ? { problem: (stdout + stderr).slice(0, 600) } : JSON.parse(line)), beatsOn };
	};
	const check = (row: string, isGood: boolean, detail: unknown) => {
		if (!isGood) failed++;
		console.log("QA " + (isGood ? "PASS" : "FAIL") + " " + kind + " " + row + ": " + JSON.stringify(detail));
	};
	const rows = Object.keys(CASES).map((row) => async () => {
		const got = await child("leave", row);
		const logged = !row.includes("log") || (row.includes("EOF") ? got.log === 117_000 : got.log === 5);
		check(row, got.answer === (row.startsWith("last") ? "exit 0 " : "exit 7 up") && got.ranOn && logged && !got.beatsOn, got);
	});
	for (const how of ["abort", "timeout"])
		rows.push(async () => {
			const got = await child(how, "loop &");
			check(how + " ends the loop", got.wasBeating === true && got.isBeating === false && !got.beatsOn, got);
		});
	rows.push(async () => {
		const got = await child("alone", "last command is PROG &");
		check("without senpi, last command is PROG &", got.code === 0 && got.ranOn, got);
	});
	rows.push(async () => {
		const got = await child("killed", "loop &");
		check("a killed senpi ends the loop", got.answer === "exit 7 up" && (process.platform !== "win32" || !got.beatsOn), got);
	});
	await Promise.all([1, 2, 3, 4].map(async () => { for (let row = rows.shift(); row; row = rows.shift()) await row(); }));
	console.log("QA " + kind + (failed === 0 ? " ALL PASS" : " " + failed + " FAILED"));
	process.exit(failed === 0 ? 0 : 1);
}

if (mode === "alone") {
	// Started directly: nobody holds a job, and nobody hears an answer.
	const code = await new Promise((resolve) =>
		spawn(exe, ["-c", CASES[name]], { cwd: dir, stdio: "ignore", windowsHide: true }).on("exit", resolve),
	);
	await wait(1_900);
	console.log(JSON.stringify({ code, ranOn: existsSync(join(dir, "out")) }));
} else if (mode === "killed") {
	const answer = await run(loop + "\nsleep 0.3; echo up; exit 7");
	console.log(JSON.stringify({ answer, host: process.pid }));
	await wait(30_000);
} else if (mode === "leave") {
	const from = performance.now();
	const isLast = name.startsWith("last");
	const answer = await run(isLast ? CASES[name] : CASES[name] + "\nsleep 0.3; echo up; exit 7");
	const ms = Math.round(performance.now() - from);
	const before = size("beat");
	await wait(1_900);
	const ranOn = name === "loop &" ? size("beat") > before : existsSync(join(dir, "out"));
	console.log(JSON.stringify({ answer, ms, ranOn, log: size("log") }));
	// On Windows the end of this process has to be enough; elsewhere senpi's quit ends the groups it tracked.
	if (process.platform !== "win32") killTrackedDetachedChildren();
} else {
	const stop = new AbortController();
	const work = run(loop + "\nwait", mode === "abort" ? { signal: stop.signal } : { timeout: 2 });
	while (size("beat") < 4) await wait(20);
	const wasBeating = true;
	if (mode === "abort") stop.abort();
	const answer = await work;
	await wait(300);
	const before = size("beat");
	await wait(1_000);
	console.log(JSON.stringify({ answer, wasBeating, isBeating: size("beat") > before }));
}
process.exit(0);
